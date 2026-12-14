import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import {
  FILE_PLACEMENT_SCHEMA_VERSION,
  MoveTableSchema,
  serializeMoveTable,
  TARGET_PLACEMENT_ROWS,
  type TargetPlacementRow,
  TRANSITIONAL_PLACEMENT_ROWS,
  type TransitionalPlacementRow,
} from "../schema/file-placement.ts";
import { listTreeFiles } from "./git-tree.ts";
import { validateMoveTable } from "./move-table-validation.ts";
import { rowsToMoves } from "./target-placement.ts";

/**
 * 本番の移動表の生成の入口 (Issue #2412、L6 target-placement-registry §5・§10)。
 * base_commit を checkout した tree の上で実行し、その tree の行の定数から表を作る。
 * 検証に 1 つでも外れたら file を書かない。
 */
export type GenerateMoveTableResult =
  | { ok: true; text: string; sha256: string; report: unknown }
  | { ok: false; code: string; detail: string[] };

export function generateMoveTable(input: {
  repo: string;
  baseCommit: string;
  selectedIds: readonly string[];
  outputPath: string;
  rows?: readonly TargetPlacementRow[];
  transitional?: readonly TransitionalPlacementRow[];
}): GenerateMoveTableResult {
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: input.repo,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  if (head !== input.baseCommit) return { ok: false, code: "head_not_base", detail: [head] };
  const tree = listTreeFiles(input.repo, input.baseCommit);
  const trackedFiles = tree
    .filter((e) => e.type === "blob" || e.type === "commit")
    .map((e) => e.path);
  const trackedTrees = new Set<string>();
  for (const file of trackedFiles) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) trackedTrees.add(parts.slice(0, i).join("/"));
  }
  const generated = rowsToMoves({
    rows: input.rows ?? TARGET_PLACEMENT_ROWS,
    transitional: input.transitional ?? TRANSITIONAL_PLACEMENT_ROWS,
    selectedIds: input.selectedIds,
    trackedFiles,
    trackedTrees: [...trackedTrees],
  });
  if (!generated.ok) return generated;
  const table = MoveTableSchema.safeParse({
    schema_version: FILE_PLACEMENT_SCHEMA_VERSION,
    base_commit: input.baseCommit,
    moves: generated.moves,
  });
  if (!table.success)
    return { ok: false, code: "schema", detail: table.error.issues.map((i) => i.message) };
  const moveTablePath = relative(input.repo, input.outputPath).split("\\").join("/");
  const violations = validateMoveTable({
    baseCommit: input.baseCommit,
    moves: table.data.moves,
    tree,
    moveTablePath,
  });
  if (violations.length > 0)
    return {
      ok: false,
      code: "validation",
      detail: violations.map((v) => `rule-${v.rule}: ${v.reason}`),
    };
  const text = serializeMoveTable(table.data);
  mkdirSync(dirname(input.outputPath), { recursive: true });
  writeFileSync(input.outputPath, text, "utf8");
  return {
    ok: true,
    text,
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    report: generated.report,
  };
}
