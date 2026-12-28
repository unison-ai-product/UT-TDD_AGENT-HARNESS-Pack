/**
 * oracle-test-trace の未 citation の案内 (issue #158)。正本の path は、その repo で実在する配置にする
 * (logical-path-roots.md §4 の「表示」)。
 */
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { resolveUniqueDualRootDoc } from "../shared/dual-root-docs.ts";

/**
 * failure 出力が是正手順を自分で案内する (issue #158 の発見可能性対策)。
 * `CANDIDATE-*` 規約は長い test-design doc の 1 行にしか無いので、gate が直し方を言う。
 */
const ORPHAN_SOURCE_PATH = "docs/test-design/harness/L7-unit-test-design.md";

/** 案内に出す正本の path。本体で移動していれば実在する配置にする。 */
export function orphanRemediation(repoRoot: string | undefined): string {
  let path: string = ORPHAN_SOURCE_PATH;
  if (repoRoot !== undefined && isHarnessSourceCheckout(repoRoot)) {
    try {
      path = resolveUniqueDualRootDoc(repoRoot, ORPHAN_SOURCE_PATH) ?? ORPHAN_SOURCE_PATH;
    } catch {
      // 両方にあるときは、案内だけは定数の path で出す (違反の判定は変えない)。
    }
  }
  return (
    "未実装 oracle は `CANDIDATE-*` で宣言し、実装 PR で Red test と同時に正規 ID へ昇格する " +
    `(正本: ${path} の CANDIDATE 節)。`
  );
}
