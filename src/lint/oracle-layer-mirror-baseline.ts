/**
 * L6 と L7 の oracle 二重定義の既存債務 (Issue #1038 AC2、dev/docs/design/harness/L6-function-design/
 * oracle-layer-mirror-gate.md §3.4 の初期 27 件)。縮小のみ可で、追加は機構退役 (A6) で消えると
 * 確定したものを除き新規 PR で行わない。解消した ID は stale として fail-close するので削除する。
 *
 * U-BACKFILL / U-GCONF の 11 件は PLAN 機構の退役 (#1078) で消える。U-RVREJ 10 件と U-SCREEN 6 件は
 * 後続の参照化 slice (L6 §6.3) で直して外す。
 */
export const ORACLE_LAYER_MIRROR_BASELINE: ReadonlySet<string> = new Set([
  "CANDIDATE-U-RVREJ-001",
  "CANDIDATE-U-RVREJ-002",
  "CANDIDATE-U-RVREJ-003",
  "CANDIDATE-U-RVREJ-004",
  "CANDIDATE-U-RVREJ-005",
  "CANDIDATE-U-RVREJ-006",
  "CANDIDATE-U-RVREJ-007",
  "CANDIDATE-U-RVREJ-008",
  "CANDIDATE-U-RVREJ-009",
  "CANDIDATE-U-RVREJ-010",
  "U-BACKFILL-001",
  "U-BACKFILL-002",
  "U-BACKFILL-003",
  "U-BACKFILL-004",
  "U-BACKFILL-005",
  "U-GCONF-001",
  "U-GCONF-002",
  "U-GCONF-003",
  "U-GCONF-004",
  "U-GCONF-005",
  "U-GCONF-006",
  "U-SCREEN-001",
  "U-SCREEN-002",
  "U-SCREEN-003",
  "U-SCREEN-004",
  "U-SCREEN-005",
  "U-SCREEN-006",
]);
