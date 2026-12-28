import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RestructureCodemodPort as GateRestructureCodemodPort } from "../../src/github/design-protection-restructure-move.ts";
import type { ReferenceCodemodReport } from "../../src/restructure/reference-codemod.ts";
import { loadGate } from "./design-protection-restructure-gate.ts";
import { gitTextRaw as git } from "./git.ts";

export type Change =
  | { kind: "added"; path: string }
  | { kind: "modified"; path: string }
  | { kind: "deleted"; path: string }
  | { kind: "renamed"; from: string; path: string };

interface Violation {
  code: string;
  path: string;
  from?: string;
}
export interface CheckResult {
  ok: boolean;
  classification: "implementation" | "non-implementation" | "restructure-move" | "unknown";
  implementationPaths: string[];
  violations: Violation[];
  error?: { code: string; detail: string };
  restructure?: {
    evaluated: boolean;
    moveTableSha256?: string;
    handEditsSha256?: string;
    codemodCommit?: string;
    expectedTree?: string;
    headTree?: string;
    reasons: { code: string; path?: string; detail?: string }[];
  };
}
export interface RestructureMovePin {
  moveTablePath: string;
  moveTableSha256: string;
  handEditsPath: string;
  handEditsSha256: string;
  codemodEntryPath: string;
  resolutionsSha256: string | null;
}
export type RestructureCodemodPort = GateRestructureCodemodPort;
export { loadGate } from "./design-protection-restructure-gate.ts";

const encoder = new TextEncoder();
function nul(...fields: string[]): Uint8Array {
  return encoder.encode(fields.length === 0 ? "" : `${fields.join("\0")}\0`);
}
function diffFor(changes: readonly Change[]): Uint8Array {
  const fields: string[] = [];
  for (const change of changes) {
    if (change.kind === "renamed") fields.push("R100", change.from, change.path);
    else
      fields.push(
        change.kind === "added" ? "A" : change.kind === "modified" ? "M" : "D",
        change.path,
      );
  }
  return nul(...fields);
}
export function fixturePin(): RestructureMovePin {
  return {
    moveTablePath:
      "docs/governance/candidates/v4-roadmap/migration/issue9999-move-table-fixture.json",
    moveTableSha256: "a".repeat(64),
    handEditsPath:
      "docs/governance/candidates/v4-roadmap/migration/issue9999-move-hand-edits-fixture.json",
    handEditsSha256: "b".repeat(64),
    codemodEntryPath: "dev/scripts/fixture-codemod.mjs",
    resolutionsSha256: null,
  };
}

export function countingCodemod(calls: { count: number }): RestructureCodemodPort {
  return {
    buildExpectedTree: () => {
      calls.count += 1;
      return { ok: true, treeOid: "e".repeat(40), report: {} };
    },
  };
}
export async function checkRestructureGate(
  changes: readonly Change[],
  pin: RestructureMovePin | null,
  codemod: RestructureCodemodPort,
  commands: string[][] = [],
): Promise<CheckResult> {
  const api = await loadGate();
  return api.checkDesignProtection({
    baseRef: "base",
    headRef: "head",
    git: {
      run: (args) => {
        commands.push([...args]);
        if (args[0] === "rev-parse")
          return encoder.encode(
            `${args.at(-1)?.includes("base") ? "a".repeat(40) : "b".repeat(40)}\n`,
          );
        if (args[0] === "merge-base" && args[1] === "--end-of-options")
          return encoder.encode(`${"c".repeat(40)}\n`);
        if (args[0] === "merge-base" && args[1] === "--is-ancestor") return encoder.encode("");
        if (args[0] === "diff") return diffFor(changes);
        throw new Error(`unexpected git command: ${args.join(" ")}`);
      },
    },
    pin,
    codemod,
  });
}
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

export { evaluateMoveFixture, fixtureCodemod } from "./design-protection-restructure-evaluate.ts";
