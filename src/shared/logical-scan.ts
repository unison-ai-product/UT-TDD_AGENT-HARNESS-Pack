/**
 * 走査の root や文書の path を文字列の定数で持つ検査が、本体と導入先で同じ対象を読むための境界
 * (dev/docs/design/harness/L6-function-design/logical-path-roots.md §3・§4)。
 *
 * 定数は再編の変換で移動先の名前に書き換わりうる。使う前に `logicalName` で論理名へ戻すので、
 * 書き換わっても書き換わらなくても、導入先は論理名だけを読み、本体の checkout は移動の前後を読む。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import type { TargetPlacementRow } from "../schema/file-placement.ts";
import { TARGET_PLACEMENT_ROWS } from "../schema/file-placement-table.ts";
import { placedRootDir } from "./design-root.ts";
import { listRootFiles, resolveUniqueDualRootDoc } from "./dual-root-docs.ts";
import { listLogicalRootFiles, toLogicalPath } from "./logical-roots.ts";

/** 移動表の行 1 つで、移動先の文書 path を移動前の path へ戻す。当たらなければ null。 */
function unplaceByRow(row: TargetPlacementRow, path: string): string | null {
  if (!path.startsWith(row.target)) return null;
  const rest = path.slice(row.target.length);
  if (row.form !== "layer-files") return row.source === null ? null : `${row.source}${rest}`;
  const placed = `L${row.toLayer}-`;
  if (!rest.startsWith(placed)) return null;
  return `${row.sourceDir}L${row.fromLayer}-${rest.slice(placed.length)}`;
}

let sortedRows: TargetPlacementRow[] | null = null;

/** 層の番号を持つ行、その中では番号を変えない行、次いで長い target の順。 */
function unplaceRows(): TargetPlacementRow[] {
  const rank = (row: TargetPlacementRow): number =>
    row.form !== "layer-files" ? 0 : row.fromLayer === row.toLayer ? 2 : 1;
  sortedRows ??= TARGET_PLACEMENT_ROWS.filter((row) => row.target.startsWith("dev/docs/")).sort(
    (a, b) => rank(b) - rank(a) || b.target.length - a.target.length,
  );
  return sortedRows;
}

/** code に書かれた root・path の定数を論理名にする。走査して得た path の分類にも使える。 */
export function logicalName(path: string): string {
  for (const row of unplaceRows()) {
    const logical = unplaceByRow(row, path);
    if (logical !== null) return logical;
  }
  return toLogicalPath(path, true);
}

/**
 * 実在する文書の repo 相対 path。無ければ null。導入先は論理名だけ、本体は移動の前後を見て、
 * 両方にあれば例外。
 */
export function logicalDocFile(repoRoot: string, path: string): string | null {
  const name = logicalName(path);
  if (isHarnessSourceCheckout(repoRoot)) return resolveUniqueDualRootDoc(repoRoot, name);
  return existsSync(join(repoRoot, name)) ? name : null;
}

/**
 * 文書 1 つを読むときの repo 相対 path。導入先は論理名だけ。本体は移動の前後のうち実在する方で、
 * 両方にあれば例外、どちらにも無ければ `logical_root_missing`。
 */
export function logicalDocPath(repoRoot: string, path: string): string {
  const found = logicalDocFile(repoRoot, path);
  if (found !== null) return found;
  const name = logicalName(path);
  if (isHarnessSourceCheckout(repoRoot)) throw new Error(`logical_root_missing: ${name}`);
  return name;
}

/** 在れば本文、無ければ null。path の解決は `logicalDocFile` に従う。 */
export function readOptionalDoc(repoRoot: string, path: string): string | null {
  const found = logicalDocFile(repoRoot, path);
  return found === null ? null : readFileSync(join(repoRoot, found), "utf8");
}

/** command の文字列にある path を論理名の表記にする。区切りは `/` にそろえる。 */
export function logicalCommand(command: string): string {
  return (["tests", "scripts"] as const).reduce(
    (text, root) => text.replaceAll(`${placedRootDir(root) ?? root}/`, `${root}/`),
    command.replaceAll("\\", "/"),
  );
}

/** scope の下の file を実際の path で返す。scope が `tests`・`scripts` なら §4 の走査の規則に従う。 */
export function listScopeFiles(repoRoot: string, scope: string, ext: RegExp): string[] {
  const name = logicalName(scope);
  const root = (["tests", "scripts"] as const).find((candidate) => candidate === name);
  return root ? listLogicalRootFiles(repoRoot, root, ext) : listRootFiles(repoRoot, name, ext);
}
