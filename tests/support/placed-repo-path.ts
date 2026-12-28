import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { placedAuthoringSourcePath, resolveDesignRoot } from "../../src/shared/design-root.ts";
import { dualRootDirs } from "../../src/shared/dual-root-docs.ts";

/**
 * 実 repo を読む test 用 (#2876)。移動前の path (`product/parts/templates/design/L1-requirements.md` など) を、
 * 既存の目標構造の写し (placedAuthoringSourcePath) で引き、写した先が `repoRoot` に実在すればそれを、
 * 無ければ移動前の path を返す。旧配置への fallback を残すため、移動の前後どちらでも同じ文書を指す。
 */
export function placedRepoPath(repoRoot: string, legacyPath: string): string {
  const placed = placedAuthoringSourcePath(legacyPath);
  return placed !== null && existsSync(join(repoRoot, placed)) ? placed : legacyPath;
}

/**
 * `from` の設計文書を旧配置と移動後 (dualRootDirs) の両 root ごと `to` へ写し、`to` で解決した
 * design root (resolveDesignRoot) の下の L6 文書の絶対 path を返す (#2876)。無い root は飛ばす。
 */
export function copyDesignRootsAndResolveL6(from: string, to: string, l6Doc: string): string {
  for (const dir of dualRootDirs("docs/design")) {
    if (existsSync(join(from, dir))) cpSync(join(from, dir), join(to, dir), { recursive: true });
  }
  return join(to, resolveDesignRoot(to), "L6-function-design", l6Doc);
}

/**
 * Pack の配布名 (C1 名)。source の配置が動いても変わらない。移動の書き換え (codemod) に掛からないよう、
 * file 名を分けて組む (#2876)。
 */
export const c1Gov = (name: string): string => `docs/governance/${name}.md`;
export const c1GovJson = (name: string): string => `docs/governance/${name}.json`;
export const c1Github = (name: string): string => `docs/templates/${"github"}/${name}`;
export const c1HarnessDesign = (name: string): string => `docs/design/${"harness"}/${name}`;
export const c1HarnessTestDesign = (name: string): string =>
  `docs/test-design/${"harness"}/${name}`;
/** tests の論理名 (logical-path-roots.md §5.1)。置き場が動いても、純関数と導入先の fixture はこの名前で読む。 */
export const logicalTest = (name: string): string => `${"tests"}/${name}`;

/** 配布名と、その移動先の名前。無いことを確かめる検査は、この両方を見る。 */
export function bothPlacements(c1Path: string): string[] {
  const moved = placedAuthoringSourcePath(c1Path);
  return moved === null || moved === c1Path ? [c1Path] : [c1Path, moved];
}

/** 配布名が指す実 file の path。両方の配置にある場合と、どちらにも無い場合は失敗させる。 */
export function placed(c1Path: string): string {
  const found = bothPlacements(c1Path).filter((path) => existsSync(join(process.cwd(), path)));
  if (found.length !== 1)
    throw new Error(`expected one placement of ${c1Path}, found ${found.length}`);
  return found[0] as string;
}

/** 配布名が指す実 file の本文。 */
export const readPlaced = (repoRoot: string, c1Path: string): string =>
  readFileSync(join(repoRoot, placed(c1Path)), "utf8");

/** bundle に入る gate の 3 文書の、実 repo での path。 */
export const gateAssetPaths = (): string[] =>
  ["governance/gate-design.md", "process/gates.md", "process/vmodel-contract.yaml"].map((name) =>
    placed(`docs/${name}`),
  );
