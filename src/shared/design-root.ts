import { existsSync } from "node:fs";
import { join } from "node:path";
import { classifyTargetPlacement } from "../restructure/target-placement.ts";
import {
  PRODUCTION_ROW_IDS,
  TARGET_PLACEMENT_ROWS,
  TRANSITIONAL_PLACEMENT_ROWS,
} from "../schema/file-placement-table.ts";
import { dualRootDirs, listRootFiles } from "./dual-root-docs.ts";

// 新 harness root を先頭に置く (vmodel-root-dual-candidate.md §2)。移動後に旧 root の残り file だけを選ばない。
const NEW_HARNESS_DESIGN_ROOT = "dev/docs/design/harness";
const HARNESS_DESIGN_ROOTS = [NEW_HARNESS_DESIGN_ROOT, "docs/design/harness"] as const;
const DESIGN_ROOT_CANDIDATES = [...HARNESS_DESIGN_ROOTS, "docs/design"] as const;
const NEW_HARNESS_TEST_DESIGN_ROOT = "dev/docs/test-design/harness";
const TEST_DESIGN_ROOT_CANDIDATES = [
  NEW_HARNESS_TEST_DESIGN_ROOT,
  "docs/test-design/harness",
  "docs/test-design",
] as const;

/** resolveVModelRoots が存在を調べる root の全候補 (doc-split の preview が sparse 展開に使う)。 */
export const V_MODEL_ROOT_CANDIDATES: readonly string[] = [
  ...new Set([...DESIGN_ROOT_CANDIDATES, ...TEST_DESIGN_ROOT_CANDIDATES]),
];

export interface VModelRoots {
  designRoot: string;
  testDesignRoot: string;
}

function firstExistingRoot(
  exists: (path: string) => boolean,
  candidates: readonly string[],
): string {
  const existing = candidates.find(exists);
  if (existing) return existing;
  const fallback = candidates[candidates.length - 1];
  if (!fallback) throw new Error("V-model root candidates must not be empty");
  return fallback;
}

/**
 * Resolve the repository's V-model authoring roots.
 *
 * The harness layout wins when both layouts exist so the source repository keeps
 * its historical paths while clean consumers can author directly under docs/.
 */
export function resolveVModelRoots(repoRoot: string = process.cwd()): VModelRoots {
  return selectVModelRoots((path) => existsSync(join(repoRoot, path)));
}

export function selectVModelRoots(exists: (path: string) => boolean): VModelRoots {
  return {
    designRoot: firstExistingRoot(exists, DESIGN_ROOT_CANDIDATES),
    testDesignRoot: firstExistingRoot(exists, TEST_DESIGN_ROOT_CANDIDATES),
  };
}

/** harness 分岐の判定 (§3)。前方一致ではなく、harness root の集合との完全一致で決める。 */
export function isHarnessDesignRoot(designRoot: string): boolean {
  return (HARNESS_DESIGN_ROOTS as readonly string[]).includes(designRoot);
}

/** 新 harness root に対応する旧 harness root。それ以外の root では null。 */
function oldHarnessRoot(root: string): string | null {
  if (root !== NEW_HARNESS_DESIGN_ROOT && root !== NEW_HARNESS_TEST_DESIGN_ROOT) return null;
  return root.slice("dev/".length);
}

const isUnder = (path: string, root: string): boolean => path.startsWith(`${root}/`);

/**
 * path が、選ばれた V-model root の検査対象か (§4.3)。root の下の path に加え、新 harness root のときだけ、
 * 移動先が未決で旧 root に残る文書 (TRANSITIONAL_PLACEMENT_ROWS に当たる path) も対象にする。
 */
export function isVModelDocPath(path: string, root: string): boolean {
  const normalized = normalizedPath(path);
  const base = normalizedPath(root).replace(/\/+$/, "");
  if (isUnder(normalized, base)) return true;
  const oldRoot = oldHarnessRoot(base);
  if (oldRoot === null || !isUnder(normalized, oldRoot)) return false;
  return TRANSITIONAL_PLACEMENT_ROWS.some((row) =>
    row.path.endsWith("/") ? normalized.startsWith(row.path) : normalized === row.path,
  );
}

/** isVModelDocPath が真の実在の `.md` を、repo 相対 path の昇順で返す (§4.3)。残置文書は旧 root の path のまま返す。 */
export function listVModelDocPaths(repoRoot: string, root: string): string[] {
  const oldRoot = oldHarnessRoot(root);
  return (oldRoot === null ? [root] : dualRootDirs(oldRoot))
    .flatMap((rel) => listRootFiles(repoRoot, rel, /\.md$/))
    .filter((path) => isVModelDocPath(path, root))
    .sort();
}

export function resolveDesignRoot(repoRoot: string = process.cwd()): string {
  return resolveVModelRoots(repoRoot).designRoot;
}

function normalizedPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function mapRoot(path: string, canonicalRoot: string, resolvedRoot: string): string | null {
  if (path === canonicalRoot) return resolvedRoot;
  const prefix = `${canonicalRoot}/`;
  if (!path.startsWith(prefix)) return null;
  return `${resolvedRoot}/${path.slice(prefix.length)}`;
}

let placement: ReturnType<typeof classifyTargetPlacement> | undefined;

/**
 * catalog の path (consumer 向けの名前) を、既存の目標構造の行で移動後の harness の path へ写す (§4.1)。
 * 移動先がちょうど 1 つのときだけ返す。anchor (`#...`) は外して引き、結果に付け直す。
 */
export function placedAuthoringSourcePath(path: string): string | null {
  const normalized = normalizedPath(path);
  const hash = normalized.indexOf("#");
  const file = hash < 0 ? normalized : normalized.slice(0, hash);
  const anchor = hash < 0 ? "" : normalized.slice(hash);
  placement ??= classifyTargetPlacement({
    rows: TARGET_PLACEMENT_ROWS,
    transitional: TRANSITIONAL_PLACEMENT_ROWS,
    selectedIds: PRODUCTION_ROW_IDS,
    isIgnored: () => false,
  });
  const suggested = placement.classify(file).suggestedPaths;
  return suggested.length === 1 ? `${suggested[0]}${anchor}` : null;
}

/** 空でない path の集合に、それぞれの写した path (§4.1) を足す。完全一致で照合する側が、移動の前後で同じ対象を引くため。 */
export function withPlacedAuthoringPaths(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const path of paths) {
    if (!path) continue;
    out.add(path);
    const placed = placedAuthoringSourcePath(path);
    if (placed) out.add(placed);
  }
  return out;
}

/** Map a catalog's canonical authoring path to the active consumer layout. */
export function resolveAuthoringSourcePath(repoRoot: string, authoringSourcePath: string): string {
  const path = normalizedPath(authoringSourcePath);
  const roots = resolveVModelRoots(repoRoot);
  // 新 harness root では、目標構造の行で写す。行の無い path は従来どおり root の付け替えで写す (§4.1)。
  const placed =
    roots.designRoot === NEW_HARNESS_DESIGN_ROOT ? placedAuthoringSourcePath(path) : null;
  return (
    placed ??
    mapRoot(path, "docs/design/harness", roots.designRoot) ??
    mapRoot(path, "docs/test-design/harness", roots.testDesignRoot) ??
    path
  );
}

export function resolveAuthoringSourceAbsolutePath(
  repoRoot: string,
  authoringSourcePath: string,
): string {
  return join(repoRoot, resolveAuthoringSourcePath(repoRoot, authoringSourcePath));
}

export function canonicalizeVModelPath(path: string): string {
  return normalizedPath(path).replace(
    /^(?:dev\/)?docs\/(design|test-design)\/harness(?=\/|$)/,
    "docs/$1",
  );
}

/**
 * 配布 template の C1 名 (consumer に届く名前) から、harness 自身の source file を選ぶ
 * (template-governance-dual-root.md §3.1)。写した path が実在すればそれを、無ければ C1 名を返す。
 */
export function selectTemplateSourcePath(
  c1Path: string,
  exists: (path: string) => boolean,
): string {
  const placed = placedAuthoringSourcePath(c1Path);
  return placed !== null && exists(placed) ? placed : c1Path;
}

export function resolveTemplateSourcePath(repoRoot: string, c1Path: string): string {
  return selectTemplateSourcePath(c1Path, (path) => existsSync(join(repoRoot, path)));
}

/**
 * 移動しない記録 (`.ut-tdd/audit/`・`.ut-tdd/evidence/`) が引用する旧 path の実在 (layer-gate-transition.md §2)。
 * 新旧どちらかの配置に有れば真、どちらにも無ければ偽。
 */
export function citedPathExists(repoRoot: string, citedPath: string): boolean {
  return existsSync(join(repoRoot, resolveTemplateSourcePath(repoRoot, citedPath)));
}

/**
 * 旧配置の dir を、path 形の行 (`source === "<oldRel>/"`) がちょうど 1 つあるときだけ、
 * その移動先の dir へ写す (§4.1)。`skills/` は classifyTargetPlacement では引けないため行を直接引く。
 */
export function placedRootDir(oldRel: string): string | null {
  const source = `${normalizedPath(oldRel).replace(/\/+$/, "")}/`;
  const targets = TARGET_PLACEMENT_ROWS.filter(
    (row) => row.form !== "layer-files" && row.source === source,
  ).map((row) => row.target.replace(/\/+$/, ""));
  return targets.length === 1 ? (targets[0] as string) : null;
}
