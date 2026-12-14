import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReferenceCodemodReport } from "../../src/restructure/reference-codemod.ts";
import {
  commit,
  fixtureMoveDesign,
  fixturePinSource,
  fixtureRepositoryPlacement,
  type MoveFixture,
  type RestructureMovePin,
  writeRepoFile,
} from "./design-protection-restructure-fixture.ts";
import {
  initializeMoveFixtureRepository,
  type MoveFixtureOptions,
} from "./design-protection-restructure-move-fixture-base.ts";
import { gitTextRaw as git } from "./git.ts";
import { removeTestTree } from "./temp-tree.ts";

export type { MoveFixture, PoisonedInput } from "./design-protection-restructure-fixture.ts";
export function makeMoveFixture(options: MoveFixtureOptions = {}): MoveFixture {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-move-"));
  const moveTablePath =
    "docs/governance/candidates/v4-roadmap/migration/issue9999-move-table-fixture.json";
  const handEditsPath =
    "docs/governance/candidates/v4-roadmap/migration/issue9999-move-hand-edits-fixture.json";
  const codemodEntryPath = options.includeProductionCodemod
    ? "scripts/codemod-restructure-internal.mjs"
    : "scripts/fixture-codemod.mjs";
  const helperPath = "scripts/fixture-codemod-lib.mjs";
  const bookkeeping = [
    "docs/design/harness/L4-basic-design/repository-placement.md",
    "docs/design/harness/L6-function-design/design-protection-restructure-move.md",
    "src/github/design-protection.ts",
  ] as const;
  const resolutionPath =
    "docs/governance/candidates/v4-roadmap/migration/issue9999-move-resolutions-fixture.json";
  const sha256 = (value: string): string =>
    createHash("sha256").update(value, "utf8").digest("hex");
  const protectedMove = options.protectedMove ?? false;
  try {
    const { original } = initializeMoveFixtureRepository({
      root,
      options,
      codemodEntryPath,
      helperPath,
      bookkeeping,
    });

    const moves = [
      ...(protectedMove
        ? [
            {
              from: "docs/design/harness/x.md",
              to: options.protectedMoveToArchive ? "docs/archive/x.md" : "design/harness/x.md",
              kind: "file",
            },
          ]
        : []),
      ...(options.moveBookkeepingDesign
        ? [
            {
              from: bookkeeping[1],
              to: "docs/archive/design-protection-restructure-move.md",
              kind: "file",
            },
          ]
        : []),
      ...(options.largeProtectedMove
        ? [{ from: "docs/design/harness/bulk", to: "design/harness/bulk", kind: "dir" }]
        : []),
      ...(options.implementationMoveOut
        ? [{ from: "src/a.ts", to: "product/a.ts", kind: "file" }]
        : []),
      ...(!options.implementationMoveOut
        ? [
            { from: "docs/templates/p", to: "product/parts/templates/prompts", kind: "dir" },
            {
              from: "docs/templates/v.json",
              to: "product/parts/templates/state/vmodel.json",
              kind: "file",
            },
          ]
        : []),
      ...(options.moveExtraCodemodSource
        ? [
            {
              from: "src/github/design-protection.test.ts",
              to: "src/github/design-protection-smoke.test.ts",
              kind: "file",
            },
          ]
        : []),
    ];
    moves.sort((left, right) => left.from.localeCompare(right.from));
    const moveTable = `${JSON.stringify(
      {
        schema_version: 1,
        base_commit: options.missingBaseCommit ? "f".repeat(40) : original,
        moves,
      },
      null,
      2,
    )}\n`;
    const moveTableSha256 = sha256(moveTable);
    const handEditFiles = [
      ...(protectedMove ? [{ path: "tests/t.test.ts", reason: "fixture manual edit" }] : []),
      ...(protectedMove && options.secondManualEdit
        ? [{ path: "tests/u.test.ts", reason: "fixture second manual edit" }]
        : []),
      ...(options.gateModuleHandEdit
        ? [{ path: "src/github/design-protection.ts", reason: "fixture gate edit" }]
        : []),
      ...(options.entryHandEdit ? [{ path: codemodEntryPath, reason: "fixture entry edit" }] : []),
      ...(options.archiveTargetHandEdit
        ? [{ path: "docs/archive/x.md", reason: "fixture outside-prefix edit" }]
        : []),
    ].sort((left, right) => left.path.localeCompare(right.path));
    const firstHandEdit = handEditFiles[0];
    if (options.handEditsInvalid === "duplicate" && firstHandEdit)
      handEditFiles.push({ ...firstHandEdit });
    if (options.handEditsInvalid === "descending") handEditFiles.reverse();
    const handEdits = `${JSON.stringify(
      {
        schema_version: 1,
        move_table_sha256: moveTableSha256,
        files: handEditFiles,
      },
      null,
      2,
    )}\n`;
    const handEditsSha256 = sha256(handEdits);

    git(root, "checkout", "-b", "base", original);
    if (!options.missingMoveTable)
      writeRepoFile(
        root,
        moveTablePath,
        options.appendNewlineToBaseMoveTable ? `${moveTable}\n` : moveTable,
      );
    if (!options.missingHandEdits) writeRepoFile(root, handEditsPath, handEdits);
    const repoPlacementContent =
      fixtureRepositoryPlacement({
        path: moveTablePath,
        digest: moveTableSha256,
        baseCommit: original,
      }) +
      (options.overlayMovedPathReference
        ? "Fixture reference: docs/design/harness/x.md\nSecond fixture reference: docs/design/harness/x.md\n"
        : "");
    writeRepoFile(root, bookkeeping[0], repoPlacementContent);
    const resolutionFile = options.resolutionFile ?? "docs/design/harness/x.md";
    const resolutionUsesOverlayBlob =
      options.overlayMovedPathReference && resolutionFile === bookkeeping[0];
    const resolutionBlob =
      (options.resolutionBlobVersion ?? (resolutionUsesOverlayBlob ? "B" : "T0")) === "B"
        ? git(root, "hash-object", resolutionFile).trim()
        : git(root, "rev-parse", `${original}:${resolutionFile}`).trim();
    const resolutionSource = resolutionUsesOverlayBlob
      ? repoPlacementContent
      : git(root, "show", `${original}:${resolutionFile}`);
    const resolvedMove = moves.find((move) => resolutionSource.includes(move.from));
    const resolutionText = resolvedMove?.from ?? resolutionSource.slice(0, 8);
    const resolutionOffset = resolvedMove
      ? Buffer.byteLength(resolutionSource.slice(0, resolutionSource.indexOf(resolutionText)))
      : 0;
    const resolutionAction = options.resolutionAction ?? "replace";
    const resolutionsContent = options.includeResolutionTable
      ? `${JSON.stringify(
          {
            schema_version: 1,
            move_table_sha256: moveTableSha256,
            supersedes: null,
            resolutions: [
              {
                file: resolutionFile,
                blob: resolutionBlob,
                offset: resolutionOffset,
                text: resolutionText,
                action: resolutionAction,
                ...(resolutionAction === "replace"
                  ? { replacement: resolvedMove?.to ?? resolutionText }
                  : {}),
              },
            ],
          },
          null,
          2,
        )}\n`
      : null;
    const resolutionsSha256 = resolutionsContent ? sha256(resolutionsContent) : null;
    if (resolutionsContent) writeRepoFile(root, resolutionPath, resolutionsContent);
    const pin: RestructureMovePin = {
      moveTablePath,
      moveTableSha256,
      handEditsPath,
      handEditsSha256,
      codemodEntryPath,
      resolutionsSha256,
    };
    writeRepoFile(root, bookkeeping[1], fixtureMoveDesign(pin));
    writeRepoFile(root, bookkeeping[2], fixturePinSource(pin));
    const firstBase = commit(root, "fixture B with pinned inputs");

    git(root, "checkout", "-b", "expected", original);
    git(root, "checkout", firstBase, "--", ...bookkeeping);
    const effectiveCommit = commit(root, "fixture T0 prime overlay");
    if (protectedMove || options.largeProtectedMove)
      mkdirSync(join(root, "design", "harness"), { recursive: true });
    if (protectedMove && options.protectedMoveToArchive)
      mkdirSync(join(root, "docs", "archive"), { recursive: true });
    if (options.moveBookkeepingDesign)
      mkdirSync(join(root, "docs", "archive"), { recursive: true });
    if (options.moveBookkeepingDesign)
      git(root, "mv", bookkeeping[1], "docs/archive/design-protection-restructure-move.md");
    if (protectedMove)
      git(
        root,
        "mv",
        "docs/design/harness/x.md",
        options.protectedMoveToArchive ? "docs/archive/x.md" : "design/harness/x.md",
      );
    if (options.largeProtectedMove)
      git(root, "mv", "docs/design/harness/bulk", "design/harness/bulk");
    if (options.implementationMoveOut) {
      mkdirSync(join(root, "product"), { recursive: true });
      git(root, "mv", "src/a.ts", "product/a.ts");
    }
    if (options.moveExtraCodemodSource)
      git(
        root,
        "mv",
        "src/github/design-protection.test.ts",
        "src/github/design-protection-smoke.test.ts",
      );
    if (!options.implementationMoveOut) {
      mkdirSync(join(root, "product", "parts", "templates"), { recursive: true });
      git(root, "mv", "docs/templates/p", "product/parts/templates/prompts");
      mkdirSync(join(root, "product", "parts", "templates", "state"), { recursive: true });
      git(root, "mv", "docs/templates/v.json", "product/parts/templates/state/vmodel.json");
    }
    if (protectedMove)
      writeRepoFile(
        root,
        "src/a.ts",
        `export const design = "${options.protectedMoveToArchive ? "docs/archive/x.md" : "design/harness/x.md"}";\n`,
      );
    if (options.overlayMovedPathReference) {
      const pinnedSource = git(root, "show", `${firstBase}:${bookkeeping[0]}`);
      const expectedPinnedSource =
        options.includeResolutionTable &&
        options.resolutionFile === bookkeeping[0] &&
        options.resolutionAction === "keep"
          ? pinnedSource.replace(
              "Second fixture reference: docs/design/harness/x.md",
              "Second fixture reference: design/harness/x.md",
            )
          : pinnedSource.replaceAll("docs/design/harness/x.md", "design/harness/x.md");
      writeRepoFile(root, bookkeeping[0], expectedPinnedSource);
    }
    if (options.largeProtectedMove) {
      for (let index = 1; index <= 60; index += 1) {
        writeRepoFile(
          root,
          `design/harness/bulk/${String(index).padStart(3, "0")}.md`,
          `rewritten-bulk-${String(index).padStart(3, "0")}-${"x".repeat(60)}\n`,
        );
      }
    }
    const expectedCommit = commit(root, "fixture expected tree");
    const expectedTree = git(root, "rev-parse", `${expectedCommit}^{tree}`).trim();

    git(root, "checkout", "base");
    let base = firstBase;
    if (options.codemodEntrySource) {
      const codemodSource = options.codemodEntrySource({
        expectedTree,
        original,
        effectiveCommit,
        moveTablePath,
        moveTableSha256,
        binaryPatch: execFileSync(
          "git",
          ["-C", root, "diff", "--binary", effectiveCommit, expectedCommit],
          {
            encoding: "buffer",
          },
        ),
      });
      writeRepoFile(root, helperPath, codemodSource);
      base = commit(root, "fixture private codemod implementation");
    }

    git(root, "checkout", "-b", "pr");
    if (protectedMove || options.largeProtectedMove || options.implementationMoveOut) {
      const codemodDiff = execFileSync(
        "git",
        ["-C", root, "diff", "--binary", effectiveCommit, expectedCommit],
        { encoding: "buffer" },
      );
      execFileSync("git", ["-C", root, "apply", "--index"], { input: codemodDiff });
    }
    if (protectedMove) {
      if (!options.omitManualEdit)
        writeRepoFile(root, "tests/t.test.ts", 'test("manual", () => {});\n');
      if (options.secondManualEdit)
        writeRepoFile(root, "tests/u.test.ts", 'test("manual-u", () => {});\n');
      if (options.archiveTargetHandEdit)
        writeRepoFile(root, "docs/archive/x.md", "manual outside-prefix edit\n");
      if (options.omitReferenceRewrite)
        writeRepoFile(
          root,
          "src/a.ts",
          'export const design = "docs/design/harness/x.md";\nexport const userEdit = true;\n',
        );
    }
    if (options.protectedMutation === "byte")
      writeRepoFile(root, "design/harness/x.md", "Original\n");
    if (options.protectedMutation === "mode")
      git(root, "update-index", "--chmod=+x", "--", "design/harness/x.md");
    if (options.protectedMutation === "added")
      writeRepoFile(root, "docs/design/harness/new.md", "added protected document\n");
    if (options.outsideImplementationEdit)
      writeRepoFile(root, "src/b.ts", "export const outsideHandEdit = true;\n");
    if (options.modifyGateModule)
      writeRepoFile(root, "src/github/design-protection.ts", "export const pin = true;\n");
    if (options.modifyPackageLock) writeRepoFile(root, "package-lock.json", '{"changed":true}\n');
    if (options.entryHandEdit)
      writeRepoFile(root, codemodEntryPath, 'import "./fixture-codemod-lib.mjs";\n// edited\n');
    if (options.ordinaryProtectedEdit) {
      writeRepoFile(
        root,
        "src/a.ts",
        'export const design = "docs/design/harness/x.md";\nexport const changed = true;\n',
      );
      writeRepoFile(root, "docs/design/harness/x.md", "changed\n");
    }
    if (options.poison === "entry") writeRepoFile(root, codemodEntryPath, "// head-side entry\n");
    if (options.poison === "move-table") writeRepoFile(root, moveTablePath, `${moveTable}\n`);
    if (options.poison === "resolution-table")
      writeRepoFile(
        root,
        resolutionPath,
        `${JSON.stringify({
          schema_version: 1,
          move_table_sha256: moveTableSha256,
          supersedes: null,
          resolutions: [],
        })}\n`,
      );
    if (options.poison === "helper") writeRepoFile(root, helperPath, "export const head = true;\n");
    const pr = commit(root, "fixture PR changes");

    git(root, "checkout", "base");
    git(root, "merge", "--quiet", "--no-ff", "pr", "-m", "fixture H");
    const head = git(root, "rev-parse", "HEAD").trim();
    const report: ReferenceCodemodReport = {
      report_kind: "restructure-codemod",
      base_commit: original,
      move_table_path: moveTablePath,
      move_table_sha256: moveTableSha256,
      codemod_commit: base,
      resolution_table: resolutionsContent
        ? { status: "selected", path: resolutionPath, sha256: resolutionsSha256 ?? "" }
        : { status: "empty", path: "", sha256: "" },
      counts: {},
      hits: [],
      stop_reasons: [],
      stopped: [],
      tail_generic: [],
      excluded: [],
      moved_file_count: options.implementationMoveOut
        ? 1
        : (protectedMove ? 3 : 2) + (options.largeProtectedMove ? 60 : 0),
      rewritten_file_count: (protectedMove ? 1 : 0) + (options.largeProtectedMove ? 60 : 0),
      tree_oid: expectedTree,
    };
    return {
      root,
      original,
      effectiveCommit,
      base,
      head,
      pr,
      expectedTree,
      moveTablePath,
      moveTableSha256,
      handEditsPath,
      handEditsSha256,
      codemodEntryPath,
      resolutionPath,
      resolutionsSha256,
      report,
    };
  } catch (error) {
    removeTestTree(root);
    throw error;
  }
}

export function fixturePinFrom(fixture: MoveFixture): RestructureMovePin {
  return {
    moveTablePath: fixture.moveTablePath,
    moveTableSha256: fixture.moveTableSha256,
    handEditsPath: fixture.handEditsPath,
    handEditsSha256: fixture.handEditsSha256,
    codemodEntryPath: fixture.codemodEntryPath,
    resolutionsSha256: fixture.resolutionsSha256,
  };
}
