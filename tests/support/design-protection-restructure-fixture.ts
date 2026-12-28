import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { buildTrustedRestructureExpectedTree } from "../../src/github/design-protection-restructure-expected-tree.ts";
import type { ReferenceCodemodReport } from "../../src/restructure/reference-codemod.ts";
import { gitTextRaw as git } from "./git.ts";

export interface RestructureMovePin {
  moveTablePath: string;
  moveTableSha256: string;
  handEditsPath: string;
  handEditsSha256: string;
  codemodEntryPath: string;
  resolutionsSha256: string | null;
}
// port の型は生成の入口の引数から引く (型を置く module に依らない)。
export type RestructureCodemodPort = NonNullable<
  Parameters<typeof buildTrustedRestructureExpectedTree>[0]["codemod"]
>;
export function writeRepoFile(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}
export function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

export type PoisonedInput = "entry" | "move-table" | "resolution-table" | "helper";

export interface MoveFixture {
  root: string;
  original: string;
  effectiveCommit: string;
  base: string;
  head: string;
  pr: string;
  expectedTree: string;
  moveTablePath: string;
  moveTableSha256: string;
  handEditsPath: string;
  handEditsSha256: string;
  codemodEntryPath: string;
  resolutionPath: string;
  resolutionsSha256: string | null;
  report: ReferenceCodemodReport;
}

export function fixtureRepositoryPlacement(
  row: {
    path: string;
    digest: string;
    baseCommit: string;
  } | null,
): string {
  const rows = row
    ? `| \`${row.path}\` | \`${row.digest}\` | \`${row.baseCommit}\` | fixture | fixture |\n`
    : "";
  return [
    "**凍結した表の一覧**",
    "",
    "| 版 (表の file) | digest (git blob の sha256) | `base_commit` | 用途 | 凍結 |",
    "|---|---|---|---|---|",
    rows.trimEnd(),
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function fixtureMoveDesign(pin: RestructureMovePin | null): string {
  const rows = pin
    ? `| ${pin.moveTablePath} | ${pin.moveTableSha256} | ${pin.handEditsPath} | ${pin.handEditsSha256} | ${pin.codemodEntryPath} | ${pin.resolutionsSha256 ?? "null"} | fixture |\n`
    : "";
  return [
    `許可した pin の一覧 (${pin ? 1 : 0} 行):`,
    "",
    "| moveTablePath | moveTableSha256 | handEditsPath | handEditsSha256 | codemodEntryPath | resolutionsSha256 | 用途 |",
    "|---|---|---|---|---|---|---|",
    rows.trimEnd(),
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function fixturePinSource(pin: RestructureMovePin | null): string {
  return [
    "export interface RestructureMovePin { moveTablePath: string; moveTableSha256: string; handEditsPath: string; handEditsSha256: string; codemodEntryPath: string; resolutionsSha256: string | null; }",
    `export const RESTRUCTURE_MOVE_PIN: RestructureMovePin | null = ${JSON.stringify(pin)};`,
    "",
  ].join("\n");
}
