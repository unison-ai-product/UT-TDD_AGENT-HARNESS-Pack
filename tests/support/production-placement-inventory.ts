import { treePathsFromFiles } from "../../src/git/tree-paths.ts";
import { rowsToMoves } from "../../src/restructure/target-placement.ts";
import {
  PRODUCTION_ROW_IDS,
  TARGET_PLACEMENT_ROWS,
  TRANSITIONAL_PLACEMENT_ROWS,
} from "../../src/schema/file-placement-table.ts";
import { dualRootDirs } from "../../src/shared/dual-root-docs.ts";
import { gitTextRaw as git } from "./git.ts";

export function productionFixtureMoves(
  root: string,
  revision: string,
  wrongTestDesignTarget: boolean,
): { from: string; to: string; kind: "file" | "dir" }[] {
  const trackedFiles = git(root, "ls-tree", "-r", "--name-only", revision)
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const production = rowsToMoves({
    rows: TARGET_PLACEMENT_ROWS,
    transitional: TRANSITIONAL_PLACEMENT_ROWS,
    selectedIds: PRODUCTION_ROW_IDS,
    trackedFiles,
    trackedTrees: treePathsFromFiles(trackedFiles),
  });
  if (!production.ok) throw new Error(`production fixture inventory: ${production.code}`);
  if (!wrongTestDesignTarget) return production.moves;
  // 移動元 (from, kind) は本番と同一のまま、test-design の 1 件の移動先だけを別 root へ向ける。
  const [testDesignRoot, newTestDesignRoot] = dualRootDirs("docs/test-design");
  const [, newGovernanceRoot] = dualRootDirs("docs/governance");
  const index = production.moves.findIndex(
    (move) => move.kind === "file" && move.from.startsWith(`${testDesignRoot}/`),
  );
  if (index < 0) throw new Error("production fixture inventory: no test-design file move");
  return production.moves.map((move, at) =>
    at === index
      ? { ...move, to: move.to.replace(`${newTestDesignRoot}/`, `${newGovernanceRoot}/`) }
      : move,
  );
}

export function productionPlacementInventory(): { files: string[]; trees: string[] } {
  const files = new Set<string>();
  const selected = new Set(PRODUCTION_ROW_IDS);
  for (const row of TARGET_PLACEMENT_ROWS) {
    if (!selected.has(row.id)) continue;
    if (row.form === "layer-files") {
      files.add(`${row.sourceDir}L${row.fromLayer}-fixture-${row.id}.md`);
      continue;
    }
    if (row.source === null || row.source === row.target) continue;
    if (row.source.endsWith("/")) {
      files.add(`${row.source}fixture-${row.id}.md`);
      for (const keep of row.keep ?? [])
        files.add(keep.endsWith("/") ? `${keep}fixture-${row.id}.md` : keep);
    } else files.add(row.source);
  }
  for (const row of TRANSITIONAL_PLACEMENT_ROWS)
    files.add(row.path.endsWith("/") ? `${row.path}fixture-${row.id}.md` : row.path);
  const ordered = [...files].sort();
  return { files: ordered, trees: treePathsFromFiles(ordered) };
}
