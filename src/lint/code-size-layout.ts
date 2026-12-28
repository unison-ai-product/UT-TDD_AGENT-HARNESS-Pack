/**
 * code-size gate の配置の境界 (dev/docs/design/harness/L6-function-design/logical-path-roots.md §5.1)。
 * 照合は論理名、表示と書き込みは実際の path にする。読み取りだけを行う。
 */
import { isHarnessSourceCheckout } from "../git/hooks-path.ts";
import { resolveUniqueDualRootDoc } from "../shared/dual-root-docs.ts";
import { logicalRootDirs, toLogicalPath } from "../shared/logical-roots.ts";
import { CODE_SIZE_BASELINE_PATH, type CodeSizeBaseline } from "./code-size.ts";

/** 作業木の baseline の path。本体は旧・新の 1 か所 (両方にあれば例外)。 */
export function codeSizeBaselinePath(repoRoot: string): string {
  if (!isHarnessSourceCheckout(repoRoot)) return CODE_SIZE_BASELINE_PATH;
  return resolveUniqueDualRootDoc(repoRoot, CODE_SIZE_BASELINE_PATH) ?? CODE_SIZE_BASELINE_PATH;
}

/** baseline の key を論理名にする。同じ論理名の行が 2 つあれば、解釈できない baseline として null。 */
export function logicalBaseline(
  baseline: CodeSizeBaseline,
  harness: boolean,
): { baseline: CodeSizeBaseline; keys: Map<string, string> } | null {
  const keys = new Map<string, string>();
  const rows: CodeSizeBaseline[string][] = [];
  for (const [key, row] of Object.entries(baseline)) {
    const logical = toLogicalPath(key, harness);
    if (keys.has(logical)) return null;
    keys.set(logical, key);
    rows.push(row);
  }
  const names = [...keys.keys()];
  return {
    baseline: Object.fromEntries(names.map((name, index) => [name, rows[index]])),
    keys,
  };
}

/** 案内に出す tests の置き場。本体で移動先があればそれを示す。 */
export function codeSizeTestsRoot(repoRoot: string): string {
  try {
    return logicalRootDirs(repoRoot, "tests").at(-1) ?? "tests";
  } catch {
    // tests の root が無いことは、走査の側が失敗にする。案内は論理名で出す。
    return "tests";
  }
}
