import { createHash } from "node:crypto";
import { listTreeFiles } from "./git-tree.ts";
import { loadMoveTableInput, MoveTableInputError } from "./move-table-input.ts";
import { type MoveTableMove, validateMoveTable } from "./move-table-validation.ts";
import { failed, git, validateCommonInputs } from "./tree-hash-support.ts";
import type { Outcome, TableInput, TreeHashInput } from "./tree-hash-types.ts";

export interface LoadedTreeHashTable {
  path: string;
  sha256: string;
  moves: readonly MoveTableMove[];
  resolutionPath: string;
  resolutionSha256: string;
}

function tableFromTestPort(input: TreeHashInput, table: TableInput): LoadedTreeHashTable | Outcome {
  if (
    !table.doc ||
    typeof table.doc !== "object" ||
    table.doc.base_commit !== input.baseCommit ||
    !Array.isArray(table.doc.moves)
  )
    return failed("table_invalid", ["testCodemodPort.moveTable.doc"], 1);
  let bytes: Buffer;
  try {
    bytes = git(input.repoDir, ["show", `${input.codemodCommit}:${table.path}`]);
  } catch {
    return failed("table_invalid", ["moveTable.path"], 1);
  }
  if (createHash("sha256").update(bytes).digest("hex") !== table.sha256)
    return failed("table_invalid", [], 1);
  const tree = listTreeFiles(input.repoDir, input.baseCommit);
  const violations = validateMoveTable({
    baseCommit: input.baseCommit,
    moves: table.doc.moves,
    tree,
    moveTablePath: table.path,
  });
  if (table.doc.base_commit !== input.baseCommit || violations.length > 0)
    return failed("table_invalid", [], violations[0]?.rule ?? 1);
  let resolutionPath = "";
  let resolutionSha256 = "";
  const candidate = listTreeFiles(input.repoDir, input.codemodCommit).find(
    (entry) => entry.type === "blob" && entry.path.endsWith("/resolution-rehearsal-canary16.json"),
  );
  if (candidate) {
    resolutionPath = candidate.path;
    resolutionSha256 = createHash("sha256")
      .update(git(input.repoDir, ["cat-file", "blob", candidate.oid]))
      .digest("hex");
  }
  return {
    path: table.path,
    sha256: table.sha256,
    moves: table.doc.moves,
    resolutionPath,
    resolutionSha256,
  };
}

function tableFromPinnedCommit(
  input: TreeHashInput,
  table: TableInput,
): LoadedTreeHashTable | Outcome {
  try {
    const loaded = loadMoveTableInput({
      repo: input.repoDir,
      baseCommit: input.baseCommit,
      codemodCommit: input.codemodCommit,
      moveTablePath: table.path,
      expectedSha256: table.sha256,
    });
    const resolution = loaded.selection.ok ? loaded.selection.table : undefined;
    return {
      path: loaded.moveTablePath,
      sha256: loaded.moveTableSha256,
      moves: loaded.moves,
      resolutionPath: resolution?.path ?? "",
      resolutionSha256: resolution?.sha256 ?? "",
    };
  } catch (error) {
    if (!(error instanceof MoveTableInputError))
      return failed("table_invalid", [error instanceof Error ? error.message : "move table"]);
    const rules = error.details.rules;
    return failed(
      error.reason,
      [error.message],
      Array.isArray(rules) && typeof rules[0] === "number" ? rules[0] : undefined,
    );
  }
}

export function loadTreeHashInputs(
  input: TreeHashInput,
): { ok: true; table: LoadedTreeHashTable } | { ok: false; failure: Outcome } {
  const commonFailure = validateCommonInputs(input);
  if (commonFailure) return { ok: false, failure: commonFailure };
  if (!input.moveTable?.path || !/^[0-9a-f]{64}$/.test(input.moveTable.sha256))
    return { ok: false, failure: failed("table_invalid", ["moveTable"], 1) };
  const loaded = input.testCodemodPort
    ? tableFromTestPort(input, input.moveTable)
    : tableFromPinnedCommit(input, input.moveTable);
  if ("exit" in loaded) return { ok: false, failure: loaded };
  return { ok: true, table: loaded };
}

export function checkVerificationInputs(input: TreeHashInput): Outcome {
  const loaded = loadTreeHashInputs(input);
  return loaded.ok ? { exit: 0, ok: true, missing: [] } : loaded.failure;
}
