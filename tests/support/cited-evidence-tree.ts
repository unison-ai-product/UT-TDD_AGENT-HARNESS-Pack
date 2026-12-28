import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { placedAuthoringSourcePath } from "../../src/shared/design-root.ts";
import { removeTestTree } from "./temp-tree.ts";

export type CitedPlacement = "old" | "new";

/** 再編の codemod が書き換えない形 (断片の結合) で作る、旧配置と新配置の tests の接頭辞。 */
export const OLD_TESTS = ["tests", ""].join("/");
export const NEW_TESTS = ["dev", OLD_TESTS].join("/");

/** 記録 (audit の表) の `...` で引用された path のうち、repo の file を指すもの。archive tag の引用は除く。 */
export function citedPathsOf(content: string): string[] {
  const cited = [...content.matchAll(/`([^`\s]+)`/g)].map((match) => match[1] ?? "");
  return [...new Set(cited)].filter((path) => /[/.]|^[A-Z]+$/.test(path) && !path.includes(":"));
}

/**
 * 記録が引用する旧 path の file を、旧配置か移動後の配置に置いた temp tree で `run` を呼ぶ (#2876)。
 * 移動後の配置は既存の目標構造の写しで決め、写し先の無い path は元の位置に置く。`omit` の path は置かない。
 */
export function withCitedTree<T>(
  tree: { cited: readonly string[]; placement: CitedPlacement; omit?: readonly string[] },
  run: (root: string) => T,
): T {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-cited-path-"));
  try {
    for (const path of tree.cited) {
      if (tree.omit?.includes(path)) continue;
      const placed = tree.placement === "new" ? placedAuthoringSourcePath(path) : null;
      const target = join(root, placed ?? path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "fixture evidence\n");
    }
    return run(root);
  } finally {
    removeTestTree(root);
  }
}
