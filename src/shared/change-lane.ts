export type ChangeLane = "doc" | "full";

export interface ChangeLaneClassification {
  lane: ChangeLane;
  reason: string;
  fileCount: number;
}

/**
 * doc-safe とみなす非正本の参照 prose prefix (allowlist の SSoT)。
 *
 * `.github/workflows/harness-check.yml` の header コメントはこの配列を転記しており、
 * `dev/tests/change-lane.test.ts` が header を parse して集合一致を検査する
 * (コメントが実装より広い allowlist を記述する drift の再発防止、2026-07-28)。
 */
export const DOC_LANE_PREFIXES = [
  "docs/archive/",
  "docs/migration/",
  "docs/reference/",
  "docs/research/",
] as const;

function normalizeChangedPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * 単一の変更 path が doc-safe allowlist に一致するか (fail-close: 未知 path は false)。
 * allowlist は意図的に狭い: 非正本の参照 prose 4 treeにある `*.md` のみ。
 */
export function isDocSafeChangePath(path: string): boolean {
  const normalized = normalizeChangedPath(path);
  if (!normalized) return false;
  return (
    DOC_LANE_PREFIXES.some((prefix) => normalized.startsWith(prefix)) && /\.md$/i.test(normalized)
  );
}

/** 変更ファイル一覧から lane を判定する純粋関数 (git 非依存、fail-close)。 */
export function classifyChangeLane(changedFiles: readonly string[]): ChangeLaneClassification {
  const files = changedFiles.map((file) => file.trim()).filter(Boolean);
  if (files.length === 0) {
    return {
      lane: "full",
      reason: "no-changed-files (fail-close: cannot confirm doc-only)",
      fileCount: 0,
    };
  }
  const unsafe = files.filter((file) => !isDocSafeChangePath(file));
  if (unsafe.length > 0) {
    return {
      lane: "full",
      reason: `non-doc-lane-path (fail-close): ${unsafe.slice(0, 5).join(", ")}${
        unsafe.length > 5 ? ", ..." : ""
      }`,
      fileCount: files.length,
    };
  }
  return {
    lane: "doc",
    reason: "all changed files match the noncanonical prose doc-lane allowlist",
    fileCount: files.length,
  };
}

/**
 * PR の版上げ CI (`release-upgrade`) を省いてよい文書の tree (allowlist の SSoT、#2321)。
 * `src/setup/distribution.ts` の `CLEAN_DENY_PREFIXES` のうち文書の tree だけで、Pack の成果物にも
 * build input (`src/setup/pack-build-inputs.ts`) にも入らない。重なりは CANDIDATE-U-CIUPG-009 が検査する
 * (L6 release-harness-development §5.3)。
 */
export const RELEASE_UPGRADE_SKIP_PREFIXES = [
  "docs/design/harness/",
  "docs/test-design/",
  "docs/plans/",
  "docs/handover/",
  "docs/archive/",
] as const;

export interface ReleaseUpgradeScope {
  run: boolean;
  reason: string;
}

function isReleaseUpgradeSkippablePath(path: string): boolean {
  // allowlist は論理名 (旧配置) で持ち、再編後の `dev/docs/` は同じ tree として照合する (#2868)。
  const normalized = normalizeChangedPath(path).replace(/^dev\/(?=docs\/)/, "");
  return (
    RELEASE_UPGRADE_SKIP_PREFIXES.some((prefix) => normalized.startsWith(prefix)) &&
    /\.md$/i.test(normalized)
  );
}

/**
 * `release-upgrade` を起動するかを決める純粋関数 (fail-close: 迷えば run = true)。
 * 省くのは pull_request で、変更が 1 件以上あり、全てが allowlist の `*.md` のときだけ。
 */
export function releaseUpgradeScope(input: {
  eventName: string;
  changedFiles: readonly string[] | null;
}): ReleaseUpgradeScope {
  if (input.eventName !== "pull_request") {
    return { run: true, reason: `event ${input.eventName || "(none)"} always runs` };
  }
  if (input.changedFiles === null) {
    return { run: true, reason: "diff unavailable (fail-close)" };
  }
  const files = input.changedFiles.map((file) => file.trim()).filter(Boolean);
  if (files.length === 0) {
    return { run: true, reason: "no-changed-files (fail-close)" };
  }
  const shipped = files.filter((file) => !isReleaseUpgradeSkippablePath(file));
  if (shipped.length > 0) {
    return {
      run: true,
      reason: `path outside the non-shipped doc trees: ${shipped.slice(0, 5).join(", ")}${
        shipped.length > 5 ? ", ..." : ""
      }`,
    };
  }
  return { run: false, reason: `all ${files.length} changed files are non-shipped docs` };
}
