import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BOOKKEEPING_PATHS } from "../../src/github/design-protection-restructure-inputs.ts";
import { aggregateContractReport } from "../../src/restructure/contract-report-aggregation.ts";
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
  fixtureLayoutPath,
  initializeMoveFixtureRepository,
  type MoveFixtureOptions,
} from "./design-protection-restructure-move-fixture-base.ts";
import { gitTextRaw as git } from "./git.ts";
import { productionFixtureMoves } from "./production-placement-inventory.ts";
import { removeTestTree } from "./temp-tree.ts";

/** 契約分類の無い合成報告の `contract_classes`・`machine_read_md`・`path_demoted` などの空の値。 */
export const EMPTY_CONTRACT_REPORT_FIELDS = (() => {
  const aggregation = aggregateContractReport({
    classObservations: [],
    pathDemotionReasons: [],
    suffixCounts: {
      upperBound: 0,
      excludedCounts: { out_of_scope_context: 0, e1: 0, e3: 0, e5: 0, basename_changed: 0 },
    },
  });
  return {
    unclassified_count: 0,
    unclassified: [],
    contract_classes: aggregation.contract_classes,
    machine_read_md: { paths: [], sha256: createHash("sha256").update("").digest("hex") },
    path_demoted: aggregation.path_demoted,
  };
})();

export type { MoveFixture, PoisonedInput } from "./design-protection-restructure-fixture.ts";
export function makeMoveFixture(options: MoveFixtureOptions = {}): MoveFixture {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-dprot-move-"));
  const moveTablePath =
    "docs/governance/candidates/v4-roadmap/migration/issue9999-move-table-fixture.json";
  const handEditsPath =
    "docs/governance/candidates/v4-roadmap/migration/issue9999-move-hand-edits-fixture.json";
  const at = (path: string): string => fixtureLayoutPath(options, path);
  const codemodEntryPath = at(
    options.includeProductionCodemod
      ? "dev/scripts/codemod-restructure-internal.mjs"
      : "dev/scripts/fixture-codemod.mjs",
  );
  const helperPath = at("dev/scripts/fixture-codemod-lib.mjs");
  const bookkeeping = BOOKKEEPING_PATHS;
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

    let moves: { from: string; to: string; kind: "file" | "dir" }[] = [
      ...(protectedMove
        ? [
            {
              from: "docs/design/harness/x.md",
              to: options.protectedMoveToArchive ? "docs/archive/x.md" : "design/harness/x.md",
              kind: "file" as const,
            },
          ]
        : []),
      ...(options.moveBookkeepingDesign
        ? [
            {
              from: bookkeeping[1],
              to: "docs/archive/design-protection-restructure-move.md",
              kind: "file" as const,
            },
          ]
        : []),
      ...(options.largeProtectedMove
        ? [{ from: "docs/design/harness/bulk", to: "design/harness/bulk", kind: "dir" as const }]
        : []),
      ...(options.implementationMoveOut
        ? [{ from: "src/a.ts", to: "product/a.ts", kind: "file" as const }]
        : []),
      ...(options.moveScriptsDirectory
        ? [{ from: "scripts", to: "dev/scripts", kind: "dir" as const }]
        : []),
      ...(!options.implementationMoveOut
        ? [
            {
              from: "docs/templates/p",
              to: "product/parts/templates/prompts",
              kind: "dir" as const,
            },
            {
              from: "docs/templates/v.json",
              to: "product/parts/templates/state/vmodel.json",
              kind: "file" as const,
            },
          ]
        : []),
      ...(options.postMoveTestDesign
        ? [
            {
              from: "docs/test-design/harness/y.md",
              to:
                options.postMoveTestDesign === "wrong-root"
                  ? "dev/docs/governance/y.md"
                  : options.postMoveTestDesign === "internal-rename"
                    ? "docs/test-design/harness/L9-unit/y.md"
                    : "dev/docs/test-design/harness/L7-unit/y.md",
              kind: "file" as const,
            },
          ]
        : []),
      ...(options.moveExtraCodemodSource
        ? [
            {
              from: "src/github/design-protection.test.ts",
              to: "src/github/design-protection-smoke.test.ts",
              kind: "file" as const,
            },
          ]
        : []),
    ];
    if (options.productionMoveTable)
      moves = productionFixtureMoves(root, original, options.postMoveTestDesign === "wrong-root");
    moves.sort((left, right) => Buffer.compare(Buffer.from(left.from), Buffer.from(right.from)));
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
      ...(options.postMoveTestDesign || options.productionMoveTable
        ? [{ path: "src/a.ts", reason: "fixture implementation edit" }]
        : []),
      ...(protectedMove
        ? [{ path: at("dev/tests/t.test.ts"), reason: "fixture manual edit" }]
        : []),
      ...(protectedMove && options.secondManualEdit
        ? [{ path: at("dev/tests/u.test.ts"), reason: "fixture second manual edit" }]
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
    const resolutionFile =
      options.resolutionFile ??
      (options.productionInventory ? bookkeeping[1] : "docs/design/harness/x.md");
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
    if (options.productionMoveTable) {
      for (const move of moves) {
        mkdirSync(dirname(join(root, move.to)), { recursive: true });
        git(root, "mv", move.from, move.to);
      }
    } else {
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
      if (options.moveScriptsDirectory) {
        mkdirSync(join(root, "dev"), { recursive: true });
        git(root, "mv", "scripts", "dev/scripts");
      }
      if (options.scriptResidual)
        writeRepoFile(root, at("dev/scripts/rogue-extra.sh"), "unexpected old scripts residual\n");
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
      if (options.postMoveTestDesign) {
        const target =
          options.postMoveTestDesign === "wrong-root"
            ? "dev/docs/governance/y.md"
            : options.postMoveTestDesign === "internal-rename"
              ? "docs/test-design/harness/L9-unit/y.md"
              : "dev/docs/test-design/harness/L7-unit/y.md";
        mkdirSync(dirname(join(root, target)), { recursive: true });
        git(root, "mv", "docs/test-design/harness/y.md", target);
      }
    }
    if (options.postMoveTestDesign === "extra-target")
      writeRepoFile(root, "dev/docs/test-design/extra.md", "extra target\n");
    if (options.postMoveTestDesign === "old-extra")
      writeRepoFile(root, "docs/test-design/harness/rogue.md", "rogue residual\n");
    if (options.postMoveTestDesign === "missing-trn")
      git(root, "rm", "-q", "docs/test-design/harness/resource-kernel-fixture-manifest.yaml");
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
    if (
      protectedMove ||
      options.largeProtectedMove ||
      options.implementationMoveOut ||
      options.moveScriptsDirectory ||
      options.postMoveTestDesign ||
      options.productionMoveTable
    ) {
      const codemodDiff = execFileSync(
        "git",
        ["-C", root, "diff", "--binary", effectiveCommit, expectedCommit],
        { encoding: "buffer" },
      );
      execFileSync("git", ["-C", root, "apply", "--index"], { input: codemodDiff });
    }
    if (protectedMove) {
      if (!options.omitManualEdit)
        writeRepoFile(root, at("dev/tests/t.test.ts"), 'test("manual", () => {});\n');
      if (options.secondManualEdit)
        writeRepoFile(root, at("dev/tests/u.test.ts"), 'test("manual-u", () => {});\n');
      if (options.archiveTargetHandEdit)
        writeRepoFile(root, "docs/archive/x.md", "manual outside-prefix edit\n");
      if (options.omitReferenceRewrite)
        writeRepoFile(
          root,
          "src/a.ts",
          'export const design = "docs/design/harness/x.md";\nexport const userEdit = true;\n',
        );
    }
    if (options.postMoveTestDesign || options.productionMoveTable)
      writeRepoFile(root, "src/a.ts", "export const implementationEdit = true;\n");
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
      ...EMPTY_CONTRACT_REPORT_FIELDS,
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
