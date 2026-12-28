import { describe, expect, it } from "vitest";
import {
  checkPostMoveProtectionReady,
  derivePostMovePaths,
  type PostMoveMove,
  type PostMoveProtectionPaths,
} from "../src/placement/post-move-protection.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";

/*
 * Issue #2339 (L6 placement-guard §5, L7 CANDIDATE-U-PLACEGUARD-051/052).
 * 移動後の path は move table の入力から与え、旧/新 root の組は dualRootDirs から得る。
 * 期待集合は trusted base file set と move table から test 側で独立に計算する。
 */

const [OLD_ROOT, NEW_ROOT] = dualRootDirs("docs/test-design").map((root) => `${root}/`) as [
  string,
  string,
];
const TRN = [
  `${OLD_ROOT}harness/proposal-document-coverage-routing.md`,
  `${OLD_ROOT}harness/resource-kernel-fixture-manifest.yaml`,
];
const CURRENT: PostMoveProtectionPaths = { implementation: ["src/"], protected: [OLD_ROOT] };

function structureDoc(paths: PostMoveProtectionPaths): string {
  const rows = (values: readonly string[]) => values.map((p) => `| \`${p}\` | x |`).join("\n");
  return [
    "| 判定 path (どれか 1 つを変える PR が実装 PR) | 対応する置き場所 |",
    "|----------|--------|",
    rows(paths.implementation),
    "",
    "| 保護 path (実装 PR では既存ファイルの変更・削除・rename を拒否) | 対応する置き場所 |",
    "|----------|--------|",
    rows(paths.protected),
    "",
  ].join("\n");
}

/** trusted base の file 集合を move table で写し、root 外へ出る test-design target の期待集合を作る。 */
function expectedMovedFiles(
  moves: readonly PostMoveMove[],
  baseFiles: readonly string[],
): string[] {
  const out: string[] = [];
  for (const move of moves) {
    if (!move.from.startsWith(OLD_ROOT) || move.to.startsWith(OLD_ROOT)) continue;
    if (move.kind === "file") out.push(move.to);
    else
      for (const file of baseFiles)
        if (file.startsWith(`${move.from}/`))
          out.push(`${move.to}/${file.slice(move.from.length + 1)}`);
  }
  return out.sort();
}

function readiness(
  moves: readonly PostMoveMove[],
  trackedFiles: readonly string[],
  protectedMovedFiles?: readonly string[],
) {
  const derived = derivePostMovePaths({ current: CURRENT, moveTable: { moves } });
  if (!derived.ok) throw new Error(`unexpected ${derived.code}`);
  return checkPostMoveProtectionReady({
    derived,
    structureDoc: structureDoc(CURRENT),
    trackedFiles: ["src/a.ts", ...trackedFiles, ...TRN],
    oldPrefixes: [OLD_ROOT],
    transitionalRows: TRN.map((path) => ({ path })),
    dualRootPaths: { implementation: ["src/"], protected: [OLD_ROOT, NEW_ROOT] },
    ...(protectedMovedFiles ? { protectedMovedFiles } : {}),
  });
}

describe("post-move design protection (f): root retention with an in-root rename", () => {
  const moves: PostMoveMove[] = [
    { from: `${OLD_ROOT}alpha`, to: `${NEW_ROOT}alpha`, kind: "dir" },
    { from: `${OLD_ROOT}kept.md`, to: `${OLD_ROOT}renamed.md`, kind: "file" },
  ];
  const baseFiles = [`${OLD_ROOT}alpha/a.md`, `${OLD_ROOT}kept.md`, ...TRN];

  it("CANDIDATE-U-PLACEGUARD-051: keeps the logical root and the directory target, and condition 4 rejects the renamed residual", () => {
    for (const ordered of [moves, [...moves].reverse()]) {
      const derived = derivePostMovePaths({ current: CURRENT, moveTable: { moves: ordered } });
      expect(derived).toMatchObject({ ok: true });
      if (!derived.ok) return;
      expect([...derived.protected].sort()).toEqual([`${NEW_ROOT}alpha/`, OLD_ROOT].sort());
      expect(derived.protectedDirectoryTargets).toEqual([`${NEW_ROOT}alpha/`]);
    }
    const moved = expectedMovedFiles(moves, baseFiles);
    const result = readiness(moves, [...moved, `${OLD_ROOT}renamed.md`], moved);
    expect(result.ok).toBe(false);
    expect(result.failures).toContainEqual({ code: "old_prefix_populated", prefix: OLD_ROOT });
  });
});

describe("post-move design protection (f): directory target exact membership", () => {
  const dirMove: PostMoveMove = {
    from: `${OLD_ROOT}harness/legacy`,
    to: `${NEW_ROOT}harness/L8-unit/legacy`,
    kind: "dir",
  };
  const fileMove: PostMoveMove = {
    from: `${OLD_ROOT}harness/L7-a.md`,
    to: `${NEW_ROOT}harness/L7-unit/L7-a.md`,
    kind: "file",
  };
  const baseFiles = [
    `${OLD_ROOT}harness/legacy/a.md`,
    `${OLD_ROOT}harness/legacy/sub/b.md`,
    `${OLD_ROOT}harness/L7-a.md`,
    ...TRN,
  ];
  const dirTarget = `${dirMove.to}/`;
  const dirOnly = expectedMovedFiles([dirMove], baseFiles);
  const mismatchAt = (prefix: string) => ({ code: "protected_file_membership_mismatch", prefix });

  it("CANDIDATE-U-PLACEGUARD-052(a): directory-only move passes when target membership matches exactly", () => {
    expect(dirOnly).toEqual([`${dirTarget}a.md`, `${dirTarget}sub/b.md`]);
    expect(readiness([dirMove], dirOnly, dirOnly)).toEqual({ ok: true, failures: [] });
  });

  it("CANDIDATE-U-PLACEGUARD-052(b): an extra file inside the directory target is a membership mismatch", () => {
    const result = readiness([dirMove], [...dirOnly, `${dirTarget}extra.md`], dirOnly);
    expect(result.failures).toEqual([mismatchAt(dirTarget)]);
  });

  it("CANDIDATE-U-PLACEGUARD-052(c): a missing expected target file is a membership mismatch", () => {
    const result = readiness([dirMove], dirOnly.slice(1), dirOnly);
    expect(result.failures).toEqual([mismatchAt(dirTarget)]);
  });

  it("CANDIDATE-U-PLACEGUARD-052(d): omitting protectedMovedFiles for a directory-only move fails closed", () => {
    expect(readiness([dirMove], dirOnly).failures).toEqual([mismatchAt(dirTarget)]);
    expect(readiness([dirMove], []).failures).toEqual([
      { code: "prefix_empty", prefix: dirTarget },
    ]);
  });

  it("CANDIDATE-U-PLACEGUARD-052(e): mixed file and directory targets compare the whole new root", () => {
    const moves = [fileMove, dirMove];
    const all = expectedMovedFiles(moves, baseFiles);
    expect(all).toEqual([fileMove.to, ...dirOnly].sort());
    expect(readiness(moves, all, all)).toEqual({ ok: true, failures: [] });
    const rootExtra = readiness(moves, [...all, `${NEW_ROOT}stray.md`], all);
    expect(rootExtra.failures).toEqual([mismatchAt(NEW_ROOT)]);
    const missing = readiness(moves, all.slice(1), all);
    expect(missing.failures).toEqual([mismatchAt(NEW_ROOT)]);
  });
});
