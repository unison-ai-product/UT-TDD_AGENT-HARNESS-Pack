import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  evaluateMoveFixture,
  writeRepoFile,
} from "./support/design-protection-restructure-fixture.ts";
import {
  fixturePinFrom,
  makeMoveFixture,
} from "./support/design-protection-restructure-move-fixture.ts";
import { gitTextRaw as git } from "./support/git.ts";
import { removeTestTree } from "./support/temp-tree.ts";

describe("issue #2344 U-DPROT-036 U-DPROT-037 U-DPROT-038 U-DPROT-039 U-DPROT-040 protected move and tree comparison Red oracles", () => {
  it("U-DPROT-037: 手編集一覧にない実装 path は outside-mismatch", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, outsideImplementationEdit: true });
    const requests: unknown[] = [];
    try {
      expect(git(fixture.root, "show", `${fixture.head}:src/b.ts`)).toBe(
        "export const outsideHandEdit = true;\n",
      );
      const baseline = await evaluateMoveFixture(fixture, fixture.head, [], { pin: null });
      expect(baseline.violations.length).toBeGreaterThan(0);
      const result = await evaluateMoveFixture(fixture, fixture.head, requests);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.classification).toBe("implementation");
      expect(result.violations).toEqual(baseline.violations);
      expect(result.restructure?.reasons).toEqual([
        expect.objectContaining({ code: "restructure-outside-mismatch", path: "src/b.ts" }),
      ]);
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-038(a): codemod の reference rewrite を適用しない", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, omitReferenceRewrite: true });
    try {
      expect(git(fixture.root, "show", `${fixture.head}:src/a.ts`)).toContain(
        '"docs/design/harness/x.md"',
      );
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "restructure-outside-mismatch", path: "src/a.ts" }),
        ]),
      );
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-038(b): 一覧に載せたが実際に編集していない file は unused", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, omitManualEdit: true });
    try {
      expect(git(fixture.root, "show", `${fixture.head}:dev/tests/t.test.ts`)).toContain(
        '"original"',
      );
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "restructure-hand-edit-unused",
            path: "dev/tests/t.test.ts",
          }),
        ]),
      );
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-038(c): 一覧の path を降順にする", {}, async () => {
    await expectInvalidHandEdits("descending");
  });

  it("U-DPROT-038(d): 一覧に同じ path を重複させる", {}, async () => {
    await expectInvalidHandEdits("duplicate");
  });

  it("U-DPROT-039(a): gate module の変更は手編集扱いできない", {}, async () => {
    await expectGateBoundary(
      { protectedMove: true, modifyGateModule: true },
      "restructure-gate-modified",
      "src/github/design-protection.ts",
      1,
    );
  });

  it("U-DPROT-039(b): 一覧に載せても gate module の変更は invalid", {}, async () => {
    await expectGateBoundary(
      { protectedMove: true, gateModuleHandEdit: true, modifyGateModule: true },
      "restructure-hand-edits-invalid",
    );
  });

  it("U-DPROT-039(c): package-lock の変更は gate modified", {}, async () => {
    await expectGateBoundary(
      { protectedMove: true, modifyPackageLock: true },
      "restructure-gate-modified",
      "package-lock.json",
      1,
    );
  });

  it("U-DPROT-039(d): codemod entry を一覧に載せるのは invalid", {}, async () => {
    await expectGateBoundary(
      { protectedMove: true, entryHandEdit: true },
      "restructure-hand-edits-invalid",
      "dev/scripts/fixture-codemod.mjs",
    );
  });

  it("U-DPROT-040(a): B の移動表 blob と pin digest が違う", {}, async () => {
    await expectDigestMismatch(
      { moveTableSha256: "f".repeat(64) },
      /move table|move.table|移動表/i,
    );
  });

  it("U-DPROT-040(b): 移動表末尾の改行差を digest mismatch にする", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, appendNewlineToBaseMoveTable: true });
    const requests: unknown[] = [];
    try {
      const tableBlob = git(fixture.root, "show", `${fixture.base}:${fixture.moveTablePath}`);
      expect(tableBlob.endsWith("\n\n")).toBe(true);
      expect(createHash("sha256").update(tableBlob, "utf8").digest("hex")).not.toBe(
        fixture.moveTableSha256,
      );
      const result = await evaluateMoveFixture(fixture, fixture.head, requests);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual([
        expect.objectContaining({
          code: "restructure-digest-mismatch",
          detail: expect.stringMatching(/move table|move.table|移動表/i),
        }),
      ]);
      expect(requests).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-040(c): working-tree CRLF ではなく B blob を digest する", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true });
    const requests: unknown[] = [];
    try {
      const blob = git(fixture.root, "show", `${fixture.base}:${fixture.moveTablePath}`);
      const crlf = blob.replace(/\n/g, "\r\n");
      writeRepoFile(fixture.root, fixture.moveTablePath, crlf);
      expect(crlf).not.toBe(blob);
      expect(createHash("sha256").update(blob, "utf8").digest("hex")).toBe(fixture.moveTableSha256);
      const result = await evaluateMoveFixture(fixture, fixture.head, requests);
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, classification: "restructure-move" });
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-040(d): 手編集一覧の pin digest を照合する", {}, async () => {
    await expectDigestMismatch({ handEditsSha256: "f".repeat(64) }, /hand.?edit|手編集/i);
  });

  it("U-DPROT-040(e): report の解決表 digest が pin と違う", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, includeResolutionTable: true });
    const requests: unknown[] = [];
    try {
      const result = await evaluateMoveFixture(fixture, fixture.head, requests, {
        report: {
          ...fixture.report,
          resolution_table: {
            status: "selected",
            path: fixture.resolutionPath,
            sha256: "f".repeat(64),
          },
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual([
        expect.objectContaining({ code: "restructure-digest-mismatch" }),
      ]);
      expect(requests).toHaveLength(1);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("036 fixture variants have distinct byte, mode, added path, escape, and low-similarity evidence", () => {
    const fixtures: ReturnType<typeof makeMoveFixture>[] = [];
    try {
      const byte = makeMoveFixture({ protectedMove: true, protectedMutation: "byte" });
      fixtures.push(byte);
      const mode = makeMoveFixture({ protectedMove: true, protectedMutation: "mode" });
      fixtures.push(mode);
      const added = makeMoveFixture({ protectedMove: true, protectedMutation: "added" });
      fixtures.push(added);
      const escaped = makeMoveFixture({
        protectedMove: true,
        protectedMoveToArchive: true,
        archiveTargetHandEdit: true,
      });
      fixtures.push(escaped);
      const lowSimilarity = makeMoveFixture({ protectedMove: true, largeProtectedMove: true });
      fixtures.push(lowSimilarity);

      expect(git(byte.root, "show", `${byte.head}:design/harness/x.md`)).toBe("Original\n");
      expect(git(byte.root, "show", `${byte.expectedTree}:design/harness/x.md`)).toBe("original\n");
      expect(git(mode.root, "ls-tree", mode.head, "design/harness/x.md")).toMatch(/^100755 /);
      expect(git(mode.root, "ls-files", "--stage", "--", "design/harness/x.md")).toMatch(
        /^100755 /,
      );
      expect(git(mode.root, "ls-tree", mode.expectedTree, "design/harness/x.md")).toMatch(
        /^100644 /,
      );
      expect(git(added.root, "cat-file", "-e", `${added.head}:docs/design/harness/new.md`)).toBe(
        "",
      );
      expect(git(escaped.root, "show", `${escaped.head}:docs/archive/x.md`)).toBe(
        "manual outside-prefix edit\n",
      );
      const lowSimilarityDiff = git(
        lowSimilarity.root,
        "diff",
        "--find-renames",
        "--name-status",
        lowSimilarity.original,
        lowSimilarity.expectedTree,
      ).split("\n");
      expect(
        lowSimilarityDiff.filter((row) => /^R\d+\t/.test(row) && row.includes("bulk/")),
      ).toEqual([]);
      expect(
        lowSimilarityDiff.filter(
          (row) =>
            row.startsWith("A\tdesign/harness/bulk/") ||
            row.startsWith("D\tdocs/design/harness/bulk/"),
        ),
      ).toHaveLength(120);
    } finally {
      for (const fixture of fixtures) removeTestTree(fixture.root);
    }
  }, 180_000); // Five real Git fixture repositories are built and inspected serially on Windows.

  it("U-DPROT-036(a): 移動先の保護文書で 1 byte が変わる", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, protectedMutation: "byte" });
    try {
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "restructure-protected-mismatch",
            path: "design/harness/x.md",
          }),
        ]),
      );
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-036(b): 移動先の保護文書の mode が変わる", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, protectedMutation: "mode" });
    try {
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "restructure-protected-mismatch",
            path: "design/harness/x.md",
          }),
        ]),
      );
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-036(c): 移動先の保護範囲に新しい文書が加わる", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, protectedMutation: "added" });
    try {
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "restructure-protected-mismatch",
            path: "docs/design/harness/new.md",
          }),
        ]),
      );
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-036(d): 一覧に載せた保護外への rename は無効", {}, async () => {
    const fixture = makeMoveFixture({
      protectedMove: true,
      protectedMoveToArchive: true,
      archiveTargetHandEdit: true,
    });
    const requests: unknown[] = [];
    try {
      const result = await evaluateMoveFixture(fixture, fixture.head, requests);
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "restructure-hand-edits-invalid",
            path: "docs/archive/x.md",
          }),
        ]),
      );
      expect(requests).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("U-DPROT-036(e): 低類似度の 60 file 移動を tree 内容で受け入れる", {}, async () => {
    const fixture = makeMoveFixture({ protectedMove: true, largeProtectedMove: true });
    try {
      const result = await evaluateMoveFixture(fixture);
      expect(result.error).toBeUndefined();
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

async function expectGateBoundary(
  options: NonNullable<Parameters<typeof makeMoveFixture>[0]>,
  reason: string,
  path?: string,
  expectedCodemodCalls = 0,
): Promise<void> {
  const fixture = makeMoveFixture(options);
  const requests: unknown[] = [];
  try {
    const result = await evaluateMoveFixture(fixture, fixture.head, requests);
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(false);
    expect(result.restructure?.reasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: reason, ...(path ? { path } : {}) }),
      ]),
    );
    expect(requests).toHaveLength(expectedCodemodCalls);
    if (expectedCodemodCalls > 0) {
      expect(requests[0]).toMatchObject({ codemodCommit: fixture.base });
    }
  } finally {
    removeTestTree(fixture.root);
  }
}

async function expectInvalidHandEdits(handEditsInvalid: "descending" | "duplicate"): Promise<void> {
  const fixture = makeMoveFixture({
    protectedMove: true,
    secondManualEdit: true,
    handEditsInvalid,
  });
  const requests: unknown[] = [];
  try {
    const result = await evaluateMoveFixture(fixture, fixture.head, requests);
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(false);
    expect(result.restructure?.reasons).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "restructure-hand-edits-invalid" })]),
    );
    expect(requests).toEqual([]);
  } finally {
    removeTestTree(fixture.root);
  }
}

async function expectDigestMismatch(
  pinOverride: Partial<ReturnType<typeof fixturePinFrom>>,
  detail: RegExp,
): Promise<void> {
  const fixture = makeMoveFixture({ protectedMove: true });
  const requests: unknown[] = [];
  try {
    const result = await evaluateMoveFixture(fixture, fixture.head, requests, {
      pin: { ...fixturePinFrom(fixture), ...pinOverride },
    });
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(false);
    expect(result.restructure?.reasons).toEqual([
      expect.objectContaining({
        code: "restructure-digest-mismatch",
        detail: expect.stringMatching(detail),
      }),
    ]);
    expect(requests).toEqual([]);
  } finally {
    removeTestTree(fixture.root);
  }
}
