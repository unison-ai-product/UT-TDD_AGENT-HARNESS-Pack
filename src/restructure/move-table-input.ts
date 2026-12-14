import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { listTreeFiles, readBlobs, type TreeEntry } from "./git-tree.ts";
import {
  type MoveTableMove,
  type MoveTableViolation,
  validateMoveTable,
} from "./move-table-validation.ts";
import {
  type ResolutionSelection,
  type ResolutionTableBlob,
  selectResolutionTable,
} from "./resolution-selection.ts";

const TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const MOVE_TABLE_ROOT = "docs/governance/candidates/v4-roadmap/migration";

export class MoveTableInputError extends Error {
  readonly reason: "input_missing" | "table_invalid";
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    reason: "input_missing" | "table_invalid",
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.reason = reason;
    this.details = details;
  }
}

export interface LoadedMoveTableInput {
  repo: string;
  baseCommit: string;
  codemodCommit: string;
  moveTablePath: string;
  moveTableSha256: string;
  moveTableBytes: Buffer;
  moves: readonly MoveTableMove[];
  baseTree: readonly TreeEntry[];
  codemodTree: readonly TreeEntry[];
  resolutionTables: readonly ResolutionTableBlob[];
  selection: ResolutionSelection;
}

function git(repo: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "buffer",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function requireCommit(repo: string, value: string, label: string): void {
  if (!/^[0-9a-f]{40}$/.test(value)) {
    throw new MoveTableInputError(
      "input_missing",
      `${label} must be a full 40-character lowercase SHA`,
    );
  }
  try {
    git(repo, ["cat-file", "-e", `${value}^{commit}`]);
  } catch {
    throw new MoveTableInputError("input_missing", `${label} is not an available commit object`);
  }
}

function validatePrerequisites(repo: string, baseCommit: string): void {
  const versionText = git(repo, ["--version"]).toString("utf8");
  const match = /git version (\d+)\.(\d+)\.(\d+)/.exec(versionText);
  if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 40)) {
    throw new MoveTableInputError("input_missing", "Git 2.40 or newer is required");
  }
  try {
    git(repo, ["merge-base", "--is-ancestor", baseCommit, "origin/main"]);
  } catch {
    throw new MoveTableInputError(
      "table_invalid",
      "base_commit must be an ancestor of origin/main (RP §4.1 rule 1)",
    );
  }
}

function readTreeBlob(repo: string, tree: readonly TreeEntry[], path: string): Buffer {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new MoveTableInputError(
      "table_invalid",
      "move table path must be a normalized repository-relative POSIX path",
    );
  }
  const entry = tree.find((candidate) => candidate.path === path && candidate.type === "blob");
  if (!entry) throw new MoveTableInputError("table_invalid", `move table blob is missing: ${path}`);
  const bytes = readBlobs(repo, [entry]).get(entry.oid);
  if (!bytes)
    throw new MoveTableInputError("table_invalid", `move table bytes are unavailable: ${path}`);
  return bytes;
}

function parseMoveTable(bytes: Buffer, baseCommit: string, path: string): readonly MoveTableMove[] {
  let value: unknown;
  try {
    value = JSON.parse(TEXT.decode(bytes));
  } catch {
    throw new MoveTableInputError("table_invalid", "move table must be valid UTF-8 JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MoveTableInputError("table_invalid", "move table must be a JSON object");
  }
  const table = value as Record<string, unknown>;
  if (Object.keys(table).sort().join(",") !== "base_commit,moves,schema_version") {
    throw new MoveTableInputError(
      "table_invalid",
      "move table must contain exactly schema_version, base_commit, and moves",
    );
  }
  if (
    table.schema_version !== 1 ||
    table.base_commit !== baseCommit ||
    !Array.isArray(table.moves)
  ) {
    throw new MoveTableInputError(
      "table_invalid",
      "move table schema_version/base_commit/moves are invalid",
    );
  }
  if (
    table.moves.some(
      (move) =>
        !move ||
        typeof move !== "object" ||
        Array.isArray(move) ||
        Object.keys(move).sort().join(",") !== "from,kind,to" ||
        typeof (move as Record<string, unknown>).from !== "string" ||
        typeof (move as Record<string, unknown>).to !== "string" ||
        ((move as Record<string, unknown>).kind !== "file" &&
          (move as Record<string, unknown>).kind !== "dir"),
    )
  ) {
    throw new MoveTableInputError(
      "table_invalid",
      "each move must contain exactly from, to, and kind",
    );
  }
  if (dirname(path).replaceAll("\\", "/") !== MOVE_TABLE_ROOT) {
    throw new MoveTableInputError("table_invalid", `move table must be under ${MOVE_TABLE_ROOT}`);
  }
  return table.moves as MoveTableMove[];
}

export function loadMoveTableInput(input: {
  repo: string;
  baseCommit: string;
  codemodCommit: string;
  moveTablePath: string;
  expectedSha256: string;
}): LoadedMoveTableInput {
  requireCommit(input.repo, input.baseCommit, "base_commit");
  requireCommit(input.repo, input.codemodCommit, "codemod commit");
  if (!/^[0-9a-f]{64}$/.test(input.expectedSha256)) {
    throw new MoveTableInputError(
      "table_invalid",
      "move-table sha256 must be 64 lowercase hexadecimal characters",
    );
  }
  validatePrerequisites(input.repo, input.baseCommit);
  const baseTree = listTreeFiles(input.repo, input.baseCommit);
  const codemodTree = listTreeFiles(input.repo, input.codemodCommit);
  const moveTableBytes = readTreeBlob(input.repo, codemodTree, input.moveTablePath);
  const moveTableSha256 = createHash("sha256").update(moveTableBytes).digest("hex");
  if (moveTableSha256 !== input.expectedSha256) {
    throw new MoveTableInputError(
      "table_invalid",
      "move table sha256 does not match expected blob bytes",
      {
        actual_move_table_sha256: moveTableSha256,
        expected_move_table_sha256: input.expectedSha256,
      },
    );
  }
  const moves = parseMoveTable(moveTableBytes, input.baseCommit, input.moveTablePath);
  const violations: readonly MoveTableViolation[] = validateMoveTable({
    baseCommit: input.baseCommit,
    moves,
    tree: baseTree,
    moveTablePath: input.moveTablePath,
  });
  if (violations.length > 0) {
    const rules = [...new Set(violations.map((violation) => violation.rule))].sort(
      (left, right) => left - right,
    );
    throw new MoveTableInputError(
      "table_invalid",
      `move table violates RP §4.1 rule(s) ${rules.join(",")}`,
      {
        rules,
        violations,
        actual_move_table_sha256: moveTableSha256,
      },
    );
  }

  const sidecarEntries = codemodTree.filter(
    (entry) =>
      entry.type === "blob" &&
      entry.path.startsWith(`${MOVE_TABLE_ROOT}/`) &&
      /^issue[0-9]+-move-resolutions-[^/]+\.json$/.test(
        entry.path.slice(MOVE_TABLE_ROOT.length + 1),
      ),
  );
  const sidecarBlobs = readBlobs(input.repo, sidecarEntries);
  const resolutionTables = sidecarEntries.map((entry) => ({
    path: entry.path,
    bytes: sidecarBlobs.get(entry.oid),
  }));
  if (resolutionTables.some((table) => !table.bytes)) {
    throw new MoveTableInputError("input_missing", "could not read all resolution sidecar blobs");
  }
  const selection = selectResolutionTable({
    moveTableSha256,
    tables: resolutionTables as ResolutionTableBlob[],
  });
  return {
    ...input,
    moveTableSha256,
    moveTableBytes,
    moves,
    baseTree,
    codemodTree,
    resolutionTables: resolutionTables as ResolutionTableBlob[],
    selection,
  };
}
