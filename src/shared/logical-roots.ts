/**
 * 本体 (harness の source repo) と導入先で同じ code が `tests`・`scripts`・`skills` を引く境界
 * (dev/docs/design/harness/L6-function-design/logical-path-roots.md)。
 *
 * code には論理名 (導入先の配置の名前) だけを書き、file に触れるときにここで実際の配置へ解決する。
 * どの関数も読み取りだけを行う。
 */
import { isHarnessSourceCheckout } from "../git/harness-source-checkout.ts";
import {
  type LogicalRoot,
  logicalRootDirs,
  movedLogicalRoot,
  singleLogicalRoot,
} from "../git/logical-root-placement.ts";
import { listRootFiles } from "./dual-root-docs.ts";

export { type LogicalRoot, logicalRootDirs, singleLogicalRoot };

/**
 * `logicalRootDirs` の各 root にある file の実際の path を昇順で返す。
 * 本体で 0 件なら `logical_root_empty`、論理名が重複すれば `logical_root_duplicate`。
 */
export function listLogicalRootFiles(repoRoot: string, root: LogicalRoot, ext: RegExp): string[] {
  const files = logicalRootDirs(repoRoot, root)
    .flatMap((dir) => listRootFiles(repoRoot, dir, ext))
    .sort();
  if (!isHarnessSourceCheckout(repoRoot)) return files;
  if (files.length === 0) throw new Error(`logical_root_empty: ${root} (${ext.source})`);
  const byLogical = new Map<string, string>();
  for (const file of files) {
    const logicalPath = toLogicalPath(file, true);
    const first = byLogical.get(logicalPath);
    if (first !== undefined) {
      throw new Error(`logical_root_duplicate: ${logicalPath} (${first}, ${file})`);
    }
    byLogical.set(logicalPath, file);
  }
  return files;
}

/** `harness` が真なら、移動先の root の下の path を論理名に戻す。それ以外はそのまま返す。 */
export function toLogicalPath(path: string, harness: boolean): string {
  if (!harness) return path;
  for (const root of ["tests", "scripts", "skills"] as const) {
    const moved = movedLogicalRoot(root);
    if (path === moved || path.startsWith(`${moved}/`)) return `${root}${path.slice(moved.length)}`;
  }
  return path;
}
