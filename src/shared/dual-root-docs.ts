/**
 * #2237 の移動前 (pre-move dual-root) に、harness 自身の文書を旧配置 (`docs/...`) と
 * 新配置 (`dev/docs/...`) の両方から列挙する。
 *
 * 片方の root だけを選ばない。両 root の実ファイルの和集合を取り、文書 ID
 * (移動後の配置での path、placedDocId) で重複を除く。同じ文書 ID が両 root に有り内容が異なるときは
 * どちらも黙って採用せず、例外で止める (fail-closed)。
 */
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isHarnessSourceCheckout } from "../git/harness-source-checkout.ts";
import type { TargetPlacementRow } from "../schema/file-placement.ts";
import { TARGET_PLACEMENT_ROWS } from "../schema/file-placement-table.ts";
import { normalizePath } from "./source-text.ts";

const NEW_ROOT_PREFIX = "dev/";
const DEV_DOC_ROWS = TARGET_PLACEMENT_ROWS.filter((row) => row.target.startsWith("dev/docs/"));
const layerPrefix = (n: number): string => `L${n}-`;

/** 移動表の行 1 つで旧配置の path を新配置へ写す。当たらなければ null。 */
function placeByRow(row: TargetPlacementRow, path: string): string | null {
  if (row.form === "layer-files") {
    const name = path.slice(row.sourceDir.length);
    if (!path.startsWith(row.sourceDir) || name.includes("/")) return null;
    if (!name.startsWith(layerPrefix(row.fromLayer))) return null;
    return `${row.target}${layerPrefix(row.toLayer)}${name.slice(layerPrefix(row.fromLayer).length)}`;
  }
  if (row.source === null || !path.startsWith(row.source)) return null;
  if ((row.keep ?? []).some((keep) => path.startsWith(keep))) return null;
  return `${row.target}${path.slice(row.source.length)}`;
}

/**
 * 旧配置の root (例: `docs/governance`) を、旧 → 新の順に両 root で返す。再編の変換で新の形に
 * 書き換わった値を渡しても同じ組を返す (logical-path-roots.md §4)。
 */
export function dualRootDirs(rel: string): readonly [string, string] {
  const oldRel = rel.startsWith(NEW_ROOT_PREFIX) ? rel.slice(NEW_ROOT_PREFIX.length) : rel;
  return [oldRel, `${NEW_ROOT_PREFIX}${oldRel}`];
}

/**
 * 旧配置の dir (例: `docs/governance`) にある単一 file を、両 root のうち実在するほうで返す
 * (絶対 path、旧 root が先)。どちらにも無いときは旧 root の path を返し、読み手の ENOENT に任せる。
 */
export function resolveDualRootFile(baseDir: string, oldRelDir: string, name: string): string {
  const candidates = dualRootDirs(oldRelDir).map((rel) => join(baseDir, rel, name));
  return candidates.find((path) => existsSync(path)) ?? candidates[0];
}

/**
 * repo 相対 path の文書 ID = 移動後の配置での path。旧配置の path は移動表
 * (TARGET_PLACEMENT_ROWS の dev/docs 行) で新配置へ写し、当たらない path (keep・経過措置で
 * 旧配置に残るもの、新配置の path) はそのまま ID とする。移動の前後で同じ文書は同じ ID になる。
 */
export function placedDocId(path: string): string {
  if (path.startsWith(NEW_ROOT_PREFIX)) return path;
  for (const row of DEV_DOC_ROWS) {
    const placed = placeByRow(row, path);
    if (placed !== null) return placed;
  }
  return path;
}

/**
 * 同じ文書 ID を持つ旧・新の path を、渡した path を先頭にして返す (dev/ を付け外しする移動だけ)。
 * 移動しない path は自分自身だけになる。
 */
export function dualRootPlacements(path: string): string[] {
  const id = placedDocId(path);
  const oldForm = id.startsWith(NEW_ROOT_PREFIX) ? id.slice(NEW_ROOT_PREFIX.length) : id;
  return [...new Set([path, ...dualRootDirs(oldForm)])].filter((form) => placedDocId(form) === id);
}

/**
 * `dev/docs/` へ移る文書 1 つの置き場を、旧・新のうち実在するほうの repo 相対 path で返す。どちらにも
 * 無ければ null。両方にあれば、内容が同じでも例外で止める (gate-asset-override-placement.md §2)。
 */
export function resolveUniqueDualRootDoc(repoRoot: string, path: string): string | null {
  const found = dualRootPlacements(path).filter((form) => existsSync(join(repoRoot, form)));
  if (found.length > 1) throw new Error(`dual_root_file_ambiguous: ${found.join(", ")}`);
  return found[0] ?? null;
}

/** Resolve moved single-document paths only in the harness source checkout. */
export function resolveLogicalRootDoc(repoRoot: string, path: string): string {
  return isHarnessSourceCheckout(repoRoot)
    ? (resolveUniqueDualRootDoc(repoRoot, path) ?? path)
    : path;
}

/**
 * repo が持つ gate asset の path。本体の source は旧・新の 1 か所、導入先は配布名の上書きだけを見る
 * (gate-asset-override-placement.md §2)。無ければ null。
 */
export function resolveGateAssetOverride(repoRoot: string, c1Path: string): string | null {
  if (isHarnessSourceCheckout(repoRoot)) return resolveUniqueDualRootDoc(repoRoot, c1Path);
  return existsSync(join(repoRoot, c1Path)) ? c1Path : null;
}

/**
 * 旧配置の dir (例: `docs/test-design/harness`) の直下にある `L<layer>-*` の文書の置き場を、
 * 旧 → 新の順に返す (末尾は `/`)。新配置の dir は移動表の layer-files の行から引く。
 * 行がちょうど 1 つに決まらないときは、片方の配置を黙って落とさず例外で止める。
 */
export function layerFileDirs(
  oldRel: string,
  layer: number,
  rows: readonly TargetPlacementRow[] = DEV_DOC_ROWS,
): readonly [string, string] {
  const sourceDir = `${oldRel}/`;
  const targets = rows.flatMap((row) =>
    row.form === "layer-files" && row.sourceDir === sourceDir && row.fromLayer === layer
      ? [row.target]
      : [],
  );
  if (targets.length !== 1) {
    throw new Error(`layer_file_dir_unresolved: ${sourceDir} L${layer} (rows=${targets.length})`);
  }
  return [sourceDir, targets[0] as string];
}

function walk(dir: string, ext: RegExp, acc: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // root が片方の配置にだけ有る (ENOENT) ときだけ空にする。それ以外 (ENOTDIR・EACCES 等) は伝搬する。
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, ext, acc);
    else if (entry.isFile() && ext.test(entry.name)) acc.push(full);
  }
}

/** 1 つの root の下 (再帰) にある実ファイルを、repo 相対 path の昇順で返す。root が無ければ空。 */
export function listRootFiles(repoRoot: string, rel: string, ext: RegExp): string[] {
  const found: string[] = [];
  walk(join(repoRoot, rel), ext, found);
  return found.map((full) => normalizePath(relative(repoRoot, full))).sort();
}

/** 旧配置の root とその新配置の両方にある実ファイルを、repo 相対 path で返す (旧 root が先)。 */
export function listDualRootFiles(repoRoot: string, oldRel: string, ext: RegExp): string[] {
  return dualRootDirs(oldRel).flatMap((rel) => listRootFiles(repoRoot, rel, ext));
}

/**
 * 文書 ID で重複を除く。先に現れた entry を残す。同じ path の再出現は黙って除く。
 * 別 path で同じ文書 ID のときは内容を比べ、異なれば例外を投げる。
 */
export function unionDualRootDocs<T extends { path: string }>(
  repoRoot: string,
  docs: readonly T[],
  readText: (absPath: string) => string = (p) => readFileSync(p, "utf8"),
): T[] {
  const kept = new Map<string, T>();
  const conflicts: string[] = [];
  for (const doc of docs) {
    const id = placedDocId(doc.path);
    const first = kept.get(id);
    if (!first) {
      kept.set(id, doc);
      continue;
    }
    if (first.path === doc.path) continue;
    if (readText(join(repoRoot, first.path)) !== readText(join(repoRoot, doc.path))) {
      conflicts.push(`${id} (${first.path} != ${doc.path})`);
    }
  }
  if (conflicts.length > 0) {
    throw new Error(`dual_root_doc_conflict: ${conflicts.join(", ")}`);
  }
  return [...kept.values()];
}

/** 旧配置の各 root とその新配置の実ファイルを、文書 ID で重複を除いた repo 相対 path で返す。 */
export function listDualRootDocPaths(
  repoRoot: string,
  oldRels: readonly string[],
  ext: RegExp,
): string[] {
  const found = oldRels.flatMap((rel) =>
    listDualRootFiles(repoRoot, rel, ext).map((path) => ({ path })),
  );
  return unionDualRootDocs(repoRoot, found).map(({ path }) => path);
}
