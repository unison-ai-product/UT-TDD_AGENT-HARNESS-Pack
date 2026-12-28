import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { TARGET_PLACEMENT_ROWS } from "../schema/file-placement-table.ts";
import { isHarnessSourceCheckout } from "./harness-source-checkout.ts";

export const LEGACY_SCRIPT_ROOT = "scripts" as const;
export type LogicalRoot = "tests" | typeof LEGACY_SCRIPT_ROOT | "skills";

/**
 * 移動の前に設定した core.hooksPath のまま hook が動くように、旧 root に残す入口 (Issue #2868)。
 * 撤去の条件は repository-placement.md §4.1 の例外。
 */
export const HOOK_COMPAT_PATHS: readonly string[] = ["commit-msg", "pre-push"].map(
  (name) => `${LEGACY_SCRIPT_ROOT}/git-hooks/${name}`,
);

/**
 * 「互換の入口の組」(logical-path-roots.md §4) の判定はここだけに置く。旧 root の下の file が入口の 2 本
 * ちょうどで、移動先の同名 file が 2 本ともあるときだけ真。
 */
function isHookCompatPair(
  legacyFiles: readonly string[],
  hasMoved: (path: string) => boolean,
): boolean {
  const moved = movedLogicalRoot(LEGACY_SCRIPT_ROOT);
  return (
    legacyFiles.length === HOOK_COMPAT_PATHS.length &&
    HOOK_COMPAT_PATHS.every(
      (path) =>
        legacyFiles.includes(path) && hasMoved(`${moved}${path.slice(LEGACY_SCRIPT_ROOT.length)}`),
    )
  );
}

/** repo の file で「互換の入口の組」を判定する。 */
export function hasHookCompatPair(repoRoot: string): boolean {
  if (!statSync(join(repoRoot, LEGACY_SCRIPT_ROOT), { throwIfNoEntry: false })?.isDirectory())
    return false;
  return isHookCompatPair(
    filesUnder(repoRoot, LEGACY_SCRIPT_ROOT),
    (path) => statSync(join(repoRoot, path), { throwIfNoEntry: false })?.isFile() === true,
  );
}

/** file の一覧が「互換の入口の組」を含むときだけ、旧側の 2 本を外した一覧を返す。 */
export function withoutHookCompat(paths: readonly string[]): string[] {
  const legacy = `${LEGACY_SCRIPT_ROOT}/`;
  const present = new Set(paths);
  const excluded = isHookCompatPair(
    [...present].filter((path) => path.startsWith(legacy)),
    (path) => present.has(path),
  );
  return excluded ? paths.filter((path) => !path.startsWith(legacy)) : [...paths];
}

function filesUnder(repoRoot: string, dir: string): string[] {
  return readdirSync(join(repoRoot, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(repoRoot, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
}

/** Placement lookup kept below shared and git callers; the table remains the single source. */
export function movedLogicalRoot(root: LogicalRoot): string {
  const source = `${root}/`;
  const targets = TARGET_PLACEMENT_ROWS.filter(
    (row) => row.form !== "layer-files" && row.source === source,
  ).map((row) => row.target.replace(/\/+$/, ""));
  if (targets.length !== 1) throw new Error(`logical_root_unresolved: ${root}`);
  return targets[0] as string;
}

/**
 * 導入先では `[root]`。本体では旧・新のうち実在する root を旧から順に返し、
 * どちらも無ければ `logical_root_missing`。旧 `scripts/` が「互換の入口の組」なら数えない。
 */
export function logicalRootDirs(repoRoot: string, root: LogicalRoot): string[] {
  if (!isHarnessSourceCheckout(repoRoot)) return [root];
  const moved = movedLogicalRoot(root);
  const existing = [root, moved].filter(
    (dir) => statSync(join(repoRoot, dir), { throwIfNoEntry: false }) !== undefined,
  );
  if (existing.length === 0) throw new Error(`logical_root_missing: ${root}`);
  if (root === LEGACY_SCRIPT_ROOT && existing.length > 1 && hasHookCompatPair(repoRoot))
    return [moved];
  return existing;
}

/** 書き込み・設定先。本体で旧・新の両方があれば `logical_root_ambiguous`。 */
export function singleLogicalRoot(repoRoot: string, root: LogicalRoot): string {
  const dirs = logicalRootDirs(repoRoot, root);
  if (dirs.length > 1) throw new Error(`logical_root_ambiguous: ${root} (${dirs.join(", ")})`);
  return dirs[0] as string;
}
