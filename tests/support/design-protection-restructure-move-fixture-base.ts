import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  commit,
  fixtureMoveDesign,
  fixturePinSource,
  fixtureRepositoryPlacement,
  type PoisonedInput,
  writeRepoFile,
} from "./design-protection-restructure-fixture.ts";
import { gitTextRaw as git } from "./git.ts";
import { productionPlacementInventory } from "./production-placement-inventory.ts";

export interface MoveFixtureOptions {
  /** 合成 repo を移動前の配置で作る (下の fixtureLayoutPath)。 */
  preMove?: boolean;
  protectedMove?: boolean;
  ordinaryProtectedEdit?: boolean;
  poison?: PoisonedInput;
  protectedMutation?: "byte" | "mode" | "added";
  protectedMoveToArchive?: boolean;
  moveBookkeepingDesign?: boolean;
  omitBookkeepingFromT0?: string;
  moveExtraCodemodSource?: boolean;
  archiveTargetHandEdit?: boolean;
  largeProtectedMove?: boolean;
  appendNewlineToBaseMoveTable?: boolean;
  includeResolutionTable?: boolean;
  resolutionFile?: string;
  resolutionAction?: "keep" | "replace";
  resolutionBlobVersion?: "T0" | "B";
  outsideImplementationEdit?: boolean;
  omitReferenceRewrite?: boolean;
  omitManualEdit?: boolean;
  handEditsInvalid?: "descending" | "duplicate";
  gateModuleHandEdit?: boolean;
  entryHandEdit?: boolean;
  modifyGateModule?: boolean;
  modifyPackageLock?: boolean;
  secondManualEdit?: boolean;
  missingMoveTable?: boolean;
  missingHandEdits?: boolean;
  missingBaseCommit?: boolean;
  implementationMoveOut?: boolean;
  productionInventory?: boolean;
  productionMoveTable?: boolean;
  moveScriptsDirectory?: boolean;
  scriptResidual?: boolean;
  codemodEntrySource?: (context: {
    expectedTree: string;
    original: string;
    effectiveCommit: string;
    moveTablePath: string;
    moveTableSha256: string;
    binaryPatch: Buffer;
  }) => string;
  overlayMovedPathReference?: boolean;
  includeProductionCodemod?: boolean;
  productionEntrySource?: string;
  crlfProbe?: boolean;
  postMoveTestDesign?:
    | "valid"
    | "wrong-root"
    | "internal-rename"
    | "extra-target"
    | "old-extra"
    | "missing-trn";
}

const PRODUCTION_CODEMOD_FILES = [
  "src/git/system-command.ts",
  "src/github/restructure-codemod-node.ts",
  "dev/scripts/codemod-restructure-internal.mjs",
  "dev/scripts/codemod-restructure.mjs",
  "src/runtime/windows-hide.ts",
  "src/restructure/git-tree.ts",
  "src/restructure/move-table-input.ts",
  "src/restructure/move-table-validation.ts",
  "src/restructure/resolution-selection.ts",
  "src/restructure/reference-scan.ts",
  "src/restructure/reference-candidates.ts",
  "src/restructure/ast-specifier-candidates.ts",
  "src/restructure/reference-contract-classification.ts",
  "src/restructure/reference-codemod.ts",
  "src/restructure/pinned-codemod-entry.ts",
  "src/restructure/contract-report-aggregation.ts",
  "src/restructure/contract-report-producer.ts",
  "src/restructure/machine-read-markdown.ts",
  "src/restructure/occurrence-key.ts",
  "src/restructure/reference-report-hit.ts",
  "src/restructure/reference-attributes.ts",
  "src/restructure/reference-commit.ts",
  "src/restructure/reference-resolution.ts",
  "src/restructure/reference-rewrite.ts",
  "src/restructure/reference-tree-plan.ts",
] as const;

/**
 * 合成 repo 内の path。移動の書き換え (codemod) はこの file の path 文字列を移動後の名前に変えるが、
 * `preMove` の fixture は移動前の tree を表すので、書き換えで付いた `dev/` を外して返す (#2868)。
 */
export function fixtureLayoutPath(options: MoveFixtureOptions, path: string): string {
  return options.preMove ? path.replace(/^dev\//, "") : path;
}

// 群で囲むのは、独立検査 6 が regex literal の先頭の `/` を絶対 path の始まりと読まないため (#2868)。
const MOVED_SCRIPTS_ROOT = /(?:dev\/scripts)(?=\/)/g;

/** Restore copied production source contents for a pre-move fixture. */
function preMoveSource(options: MoveFixtureOptions, source: string): string {
  if (!options.preMove) return source;
  return source.replace(MOVED_SCRIPTS_ROOT, "scripts").replaceAll('"../../src/', '"../src/');
}

/** Build the original fixture commit and its trusted bookkeeping skeleton. */
export function initializeMoveFixtureRepository({
  root,
  options,
  codemodEntryPath,
  helperPath,
  bookkeeping,
}: {
  root: string;
  options: MoveFixtureOptions;
  codemodEntryPath: string;
  helperPath: string;
  bookkeeping: readonly [string, string, string];
}): { original: string } {
  const at = (path: string): string => fixtureLayoutPath(options, path);
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "UT-TDD test");
  if (options.includeProductionCodemod) {
    for (const path of PRODUCTION_CODEMOD_FILES)
      writeRepoFile(
        root,
        at(path),
        preMoveSource(options, readFileSync(join(process.cwd(), path), "utf8")),
      );
    writeRepoFile(
      root,
      "package-lock.json",
      readFileSync(join(process.cwd(), "package-lock.json"), "utf8"),
    );
  }
  if (options.protectedMutation === "mode") git(root, "config", "core.filemode", "false");
  if (!options.productionInventory) writeRepoFile(root, "docs/design/harness/x.md", "original\n");
  writeRepoFile(
    root,
    at("dev/docs/design/harness/L6-function-design/design-protection-diff-gate.md"),
    "frozen fixture design\n",
  );
  if (!options.productionInventory)
    writeRepoFile(root, "docs/test-design/harness/y.md", "test design\n");
  if (options.postMoveTestDesign) {
    writeRepoFile(
      root,
      "docs/test-design/harness/proposal-document-coverage-routing.md",
      "trn 013\n",
    );
    writeRepoFile(
      root,
      "docs/test-design/harness/resource-kernel-fixture-manifest.yaml",
      "trn 014\n",
    );
  }
  // 実 repo の移動後 path は `dev/scripts/`。移動前 fixture では各 path occurrence を戻す。
  const structure = readFileSync(
    join(process.cwd(), "dev/docs/governance/repository-structure.md"),
    "utf8",
  );
  const preMoveStructure = structure.replace(MOVED_SCRIPTS_ROOT, "scripts");
  writeRepoFile(
    root,
    at("dev/docs/governance/repository-structure.md"),
    options.preMove ? preMoveStructure : structure,
  );
  writeRepoFile(root, "src/a.ts", 'export const design = "docs/design/harness/x.md";\n');
  if (options.moveExtraCodemodSource)
    writeRepoFile(
      root,
      "src/github/design-protection.test.ts",
      'export const move = "docs/templates/p";\n',
    );
  if (!options.productionInventory) {
    writeRepoFile(root, "docs/templates/p/template.txt", "template\n");
    writeRepoFile(root, "docs/templates/v.json", '{"version":1}\n');
  }
  writeRepoFile(root, at("dev/tests/t.test.ts"), 'test("original", () => {});\n');
  if (options.crlfProbe) {
    writeRepoFile(root, ".gitattributes", "dev/scripts/crlf-probe.ps1 text eol=crlf\n");
    writeRepoFile(root, "dev/scripts/crlf-probe.ps1", "Write-Output 'crlf-probe'\n");
  }
  if (!options.includeProductionCodemod) {
    writeRepoFile(
      root,
      codemodEntryPath,
      'export { runCodemodWithEffectiveTree } from "./fixture-codemod-lib.mjs";\n',
    );
    writeRepoFile(root, helperPath, "export const fixture = true;\n");
  }
  if (options.productionEntrySource)
    writeRepoFile(root, codemodEntryPath, options.productionEntrySource);
  writeRepoFile(
    root,
    "src/github/design-protection-restructure-move.ts",
    "// fixture gate module\n",
  );
  writeRepoFile(
    root,
    "src/github/design-protection-restructure-codemod.ts",
    "// fixture gate module\n",
  );
  writeRepoFile(
    root,
    "src/github/design-protection-restructure-inputs.ts",
    "// fixture gate module\n",
  );
  writeRepoFile(
    root,
    "src/github/design-protection-restructure-expected-tree.ts",
    "// fixture gate module\n",
  );
  writeRepoFile(root, "src/github/restructure-codemod-node.ts", "// fixture gate module\n");
  if (!options.includeProductionCodemod)
    writeRepoFile(root, "src/git/system-command.ts", "// fixture gate module\n");
  writeRepoFile(root, bookkeeping[0], fixtureRepositoryPlacement(null));
  if (options.omitBookkeepingFromT0 !== bookkeeping[1])
    writeRepoFile(root, bookkeeping[1], fixtureMoveDesign(null));
  writeRepoFile(root, bookkeeping[2], fixturePinSource(null));
  if (options.secondManualEdit)
    writeRepoFile(root, at("dev/tests/u.test.ts"), 'test("original-u", () => {});\n');
  if (options.gateModuleHandEdit || options.modifyGateModule)
    writeRepoFile(root, "src/github/design-protection.ts", "export const pin = null;\n");
  if (options.modifyPackageLock) writeRepoFile(root, "package-lock.json", "{}\n");
  if (options.largeProtectedMove) {
    for (let index = 1; index <= 60; index += 1) {
      writeRepoFile(
        root,
        `docs/design/harness/bulk/${String(index).padStart(3, "0")}.md`,
        `original-bulk-${String(index).padStart(3, "0")}\n`,
      );
    }
  }
  if (options.productionInventory) {
    for (const path of productionPlacementInventory().files)
      if (!existsSync(join(root, path)))
        writeRepoFile(root, path, `production inventory ${path}\n`);
  }
  const original = commit(root, "fixture O");
  git(root, "update-ref", "refs/remotes/origin/main", original);
  return { original };
}
