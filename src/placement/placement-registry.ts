import { runHookReadOnlyGit } from "../git/hook-read-only-git.ts";
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { classifyTargetPlacement } from "../restructure/target-placement.ts";
import { classifyPlacementPath } from "../schema/file-placement.ts";
import {
  PRODUCTION_ROW_IDS,
  TARGET_PLACEMENT_ROWS,
  TRANSITIONAL_PLACEMENT_ROWS,
} from "../schema/file-placement-table.ts";
import type { PlacementRegistryPort } from "./placement-registry-port.ts";

/**
 * 置き場 registry の解決口 (L6 placement-guard §1)。registry の実体は
 * `src/schema/file-placement-table.ts` の目標構造の行と経過措置の行 (target-placement-registry.md §6)。
 * ignore 対象の判定 (`isIgnored`) は呼び出し側が注入する (hook は `createGitIgnoreCheck`、doctor は tracked file なので既定の false)。
 */
export function resolvePlacementRegistry(
  isIgnored: (path: string) => boolean = () => false,
): PlacementRegistryPort | undefined {
  return classifyTargetPlacement({
    rows: TARGET_PLACEMENT_ROWS,
    transitional: TRANSITIONAL_PLACEMENT_ROWS,
    selectedIds: PRODUCTION_ROW_IDS,
    isIgnored,
  });
}

/**
 * repo に合う registry (doctor 用)。目標構造の行は本体の checkout だけに当て、導入先は配布名の配置の
 * path ルール (段階 1) で判定する。導入先の普通の `tests`・`scripts` を誤配置と報告しない。
 */
export function resolvePlacementRegistryForRepo(
  repoRoot: string,
): PlacementRegistryPort | undefined {
  if (isHarnessSourceCheckout(repoRoot)) return resolvePlacementRegistry();
  return { classify: (path) => classifyPlacementPath(path) };
}

/**
 * hook 用の ignore 判定 (L6 §1、repository-placement.md §4.2)。hook-safe な read-only git
 * (`check-ignore -q --no-index`) だけを使う。ignore 対象なら exit 0、そうでなければ exit 1 で例外になる。
 * git が使えないときは ignore 扱いにしない。
 */
export function createGitIgnoreCheck(repoRoot: string): (path: string) => boolean {
  return (path) => {
    try {
      runHookReadOnlyGit(["-C", repoRoot, "check-ignore", "-q", "--no-index", "--", path], {
        stdio: "ignore",
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  };
}
