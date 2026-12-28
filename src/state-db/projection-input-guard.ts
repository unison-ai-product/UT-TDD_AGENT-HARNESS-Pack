/**
 * projection writer の入力欠落の検出 (issue #2476, UTV4-AC-037 c)。
 * 契約: dev/docs/design/harness/L6-function-design/machine-record-placement.md §5。
 * 入力が無いことを空の成功にしないため、投影の前に置き場の有無だけを確かめる。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RebuildHarnessDbResult } from "./projection-writer.ts";

// #2237: 移動後の新配置 (dev/・product/) も入力の置き場として受け付ける。
const INPUT_ROOTS = ["docs", "skills", "src", "tests", ".ut-tdd", "dev", "product"] as const;

export function projectionInputFinding(repoRoot: string): string | null {
  if (!existsSync(repoRoot)) return "projection_repo_root_missing";
  return INPUT_ROOTS.some((name) => existsSync(join(repoRoot, name)))
    ? null
    : "projection_inputs_absent";
}

/** 入力欠落のときだけ、`ok=false` の結果 (空の成功ではない) を返す。 */
export function projectionInputFailure(
  repoRoot: string,
  dbPath: string,
): RebuildHarnessDbResult | null {
  const finding = projectionInputFinding(repoRoot);
  return finding === null
    ? null
    : { ok: false, path: dbPath, rowCounts: {}, findings: [finding], inputs: {} };
}
