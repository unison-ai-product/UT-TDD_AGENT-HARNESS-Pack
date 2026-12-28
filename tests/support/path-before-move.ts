import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mapMovedPath } from "../../src/restructure/reference-candidates.ts";
import type { MoveEntry } from "../../src/restructure/reference-scan.ts";
import { PRODUCTION_MOVE_TABLE_PATH } from "../../src/schema/file-placement-table.ts";
import { logicalName } from "../../src/shared/logical-scan.ts";
import { headSnapshotRoot } from "./workspace-roots.ts";

let reversed: MoveEntry[] | undefined;

/**
 * 追跡 path を移動前の名前に戻す。移動前の path はそのまま返す。`logicalName` は配布 template の
 * 新配置を戻さないので移動表の逆写像を優先し、表の基点より後に増えた file だけ論理名で戻す (#2868)。
 */
export function pathBeforeMove(path: string): string {
  if (!reversed) {
    const text = readFileSync(join(headSnapshotRoot(), PRODUCTION_MOVE_TABLE_PATH), "utf8");
    const { moves } = JSON.parse(text) as { moves: MoveEntry[] };
    reversed = moves.map((move) => ({ ...move, from: move.to, to: move.from }));
  }
  return mapMovedPath(path, reversed) ?? logicalName(path);
}
