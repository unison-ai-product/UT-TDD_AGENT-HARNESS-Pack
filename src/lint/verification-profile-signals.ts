/**
 * 変更 path から検証の発火条件を決める。`verification-profile.ts` の推奨が使う。
 */
import { TARGET_PLACEMENT_ROWS } from "../schema/file-placement-table.ts";
import { dualRootDirs } from "../shared/dual-root-docs.ts";
import { normalizePath } from "./shared.ts";
import type { VerificationSignal } from "./verification-profile-types.ts";

const MOVED_TARGETS = TARGET_PLACEMENT_ROWS.map((row) => row.target).filter((target) =>
  target.startsWith("dev/"),
);

/**
 * 種類の判定に使う path の形。移動表の dev/ 行に当たる path は旧配置の形に戻し、旧・新の両方で
 * 照合する。両方で照合するので、下の pattern が移動で新配置の表記に書き換わっても結果は変わらない。
 * 結果に載せる path (changedFiles・reasons・edges) は元のまま。
 */
function classificationPaths(path: string): readonly string[] {
  const p = normalizePath(path);
  const moved = MOVED_TARGETS.some((target) => p.startsWith(target));
  // 移動表に無い dev/ の下は移動した path ではない。dualRootDirs は先頭の dev/ を外すので渡さない。
  if (!moved && p.startsWith("dev/")) return [p];
  return dualRootDirs(moved ? p.slice("dev/".length) : p);
}

export function signalForPath(path: string): VerificationSignal[] {
  const forms = classificationPaths(path);
  const has = (pattern: RegExp): boolean => forms.some((form) => pattern.test(form));
  const signals: VerificationSignal[] = [];
  if (has(/^src\/.+\.(ts|tsx)$/) || has(/^tests\/.+\.test\.ts$/)) {
    signals.push("source_change");
  }
  if (
    has(/^src\/web\//) ||
    has(/^src\/.+\.(tsx)$/) ||
    has(/^docs\/design\/harness\/.+(ui|frontend|browser|a11y|visual)/i)
  ) {
    signals.push("ui_flow");
  }
  if (
    has(/(^|\/)(db|database|migration|migrations|schema)(\/|\.|-)/i) ||
    has(/^docs\/design\/harness\/L5-detailed-design\/physical-data\.md$/)
  ) {
    signals.push("db_integration");
  }
  if (has(/(^|\/)(api|contract|openapi|external-api)(\/|\.|-)/i)) {
    signals.push("api_mock_gap");
  }
  if (has(/(^|\/)(mcp|plugin|plugins)(\/|\.|-)/i) || has(/\.vscode\/mcp\.json$/)) {
    signals.push("mcp_profile_changed");
  }
  if (has(/^\.github\//) || has(/^docs\/process\//)) {
    signals.push("external_issue", "workflow_policy");
  }
  if (has(/^docs\/(governance|design|adr|process)\//) || has(/^\.ut-tdd\/audit\//)) {
    signals.push("doc_backprop");
  }
  return [...new Set(signals)].sort();
}
