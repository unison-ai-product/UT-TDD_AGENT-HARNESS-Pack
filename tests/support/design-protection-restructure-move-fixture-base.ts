import { readFileSync } from "node:fs";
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

export interface MoveFixtureOptions {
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
}

const PRODUCTION_CODEMOD_FILES = [
  "src/git/system-command.ts",
  "src/github/restructure-codemod-node.ts",
  "scripts/codemod-restructure-internal.mjs",
  "scripts/codemod-restructure.mjs",
  "src/runtime/windows-hide.ts",
  "src/restructure/git-tree.ts",
  "src/restructure/move-table-input.ts",
  "src/restructure/move-table-validation.ts",
  "src/restructure/resolution-selection.ts",
  "src/restructure/reference-scan.ts",
  "src/restructure/reference-candidates.ts",
  "src/restructure/reference-codemod.ts",
  "src/restructure/reference-attributes.ts",
  "src/restructure/reference-commit.ts",
  "src/restructure/reference-resolution.ts",
  "src/restructure/reference-rewrite.ts",
  "src/restructure/reference-tree-plan.ts",
] as const;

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
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "UT-TDD test");
  if (options.includeProductionCodemod) {
    for (const path of PRODUCTION_CODEMOD_FILES)
      writeRepoFile(root, path, readFileSync(join(process.cwd(), path), "utf8"));
  }
  if (options.protectedMutation === "mode") git(root, "config", "core.filemode", "false");
  writeRepoFile(root, "docs/design/harness/x.md", "original\n");
  writeRepoFile(
    root,
    "docs/design/harness/L6-function-design/design-protection-diff-gate.md",
    "frozen fixture design\n",
  );
  writeRepoFile(root, "docs/test-design/harness/y.md", "test design\n");
  writeRepoFile(root, "src/a.ts", 'export const design = "docs/design/harness/x.md";\n');
  if (options.moveExtraCodemodSource)
    writeRepoFile(
      root,
      "src/github/design-protection.test.ts",
      'export const move = "docs/templates/p";\n',
    );
  writeRepoFile(root, "docs/templates/p/template.txt", "template\n");
  writeRepoFile(root, "docs/templates/v.json", '{"version":1}\n');
  writeRepoFile(root, "tests/t.test.ts", 'test("original", () => {});\n');
  if (!options.includeProductionCodemod) {
    writeRepoFile(
      root,
      codemodEntryPath,
      'export { runCodemodWithEffectiveTree } from "./fixture-codemod-lib.mjs";\n',
    );
    writeRepoFile(root, helperPath, "export const fixture = true;\n");
  }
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
    writeRepoFile(root, "tests/u.test.ts", 'test("original-u", () => {});\n');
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
  const original = commit(root, "fixture O");
  git(root, "update-ref", "refs/remotes/origin/main", original);
  return { original };
}
