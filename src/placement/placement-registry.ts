import { runHookReadOnlyGit } from "../git/hook-read-only-git.ts";
import { classifyPlacementPath } from "../schema/file-placement.ts";
import type { PlacementRegistryPort } from "./placement-registry-port.ts";

/**
 * 置き場 registry の解決口 (L6 placement-guard §1)。registry の実体は
 * `src/schema/file-placement.ts` の段階 1 path ルール (repository-placement.md §4.2)。
 * ignore 対象の判定 (`isIgnored`) は呼び出し側が注入する (hook は `createGitIgnoreCheck`、doctor は tracked file なので既定の false)。
 */
export function resolvePlacementRegistry(
  isIgnored: (path: string) => boolean = () => false,
): PlacementRegistryPort | undefined {
  return { classify: (path) => classifyPlacementPath(path, isIgnored) };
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
