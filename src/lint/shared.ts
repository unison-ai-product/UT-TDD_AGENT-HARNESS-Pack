// A-120 共通化: lint / vmodel が各自コピペしていた frontmatter / DbC / TS module 判定を単一正本化する。
// 配置 = src/lint (domain-boundary: lint 内 import と vmodel→lint import は許可)。
import { basename, isAbsolute, relative, resolve } from "node:path";
import type ts from "typescript";
import { citedPathExists } from "../shared/design-root.ts";
import { normalizePath } from "../shared/source-text.ts";

export { normalizePath } from "../shared/source-text.ts";

/**
 * frontmatter 1 行 `key: value` の value を取り出す。
 * 末尾の YAML inline コメント (` # ...`) は値に含めない (scrum-reverse 版を canonical 採用)。
 * 値なし / key 不在は undefined。
 */
export function fmValue(content: string, key: string): string | undefined {
  return content.match(new RegExp(`^${key}:\\s*(.+?)\\s*(?:#.*)?$`, "m"))?.[1]?.trim();
}

// L6 機能設計の DbC テーブル見出し (関数仕様の substance マーカー)。
// l6-completion (freeze readiness) と l6-fr-coverage (FR 被覆) が同一判定を要するため共有する。
const DBC_TABLE_FULL =
  /\|\s*Function\(s\)\s*\|\s*Signature\s*\|\s*pre\s*\|\s*post\s*\|\s*invariant\s*\|\s*oracle\s*\|/i;
const DBC_TABLE_MIN = /\|\s*Function\s*\|\s*Signature\s*\|\s*pre\s*\|\s*post/i;

/** L6 spec doc が DbC 契約テーブル (Function/Signature/pre/post...) を持つか。 */
export function hasDbcTable(text: string): boolean {
  return DBC_TABLE_FULL.test(text) || DBC_TABLE_MIN.test(text);
}

// A-120 I-2: coding-rules / ddd-tdd-rules の境界チェックが各自コピペしていた
// TS module 解決 helper を単一正本化する (boundary 判定そのものは各 lint で別ルール = 統合しない)。

/** AST ノード位置 → 1-origin 行番号。 */
export function lineOf(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

/** `src/<module>/...` の <module> 名 (src 直下ファイルは拡張子除く basename)。src 外は null。 */
export function sourceModule(path: string): string | null {
  const parts = normalizePath(path).split("/");
  if (parts[0] !== "src") return null;
  if (parts.length === 2) return basename(parts[1], ".ts");
  return parts[1] ?? null;
}

/** 相対 import specifier を解決し、import 先の src module 名を返す。外部/src 外は null。 */
export function importedSourceModule(fromPath: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const fromParts = normalizePath(fromPath).split("/");
  if (fromParts[0] !== "src") return null;
  const resolvedParts: string[] = [];
  for (const part of [...fromParts.slice(0, -1), ...specifier.split("/")]) {
    if (!part || part === ".") continue;
    if (part === "..") {
      resolvedParts.pop();
      continue;
    }
    resolvedParts.push(part);
  }
  if (resolvedParts[0] !== "src") return null;
  if (resolvedParts.length === 2) return basename(resolvedParts[1], ".ts");
  return resolvedParts[1] ?? null;
}

/** L2 画面一覧表の必須列。G10 (right-arm-static) と consumer の G1-trace が共有する。 */
export const REQUIRED_L2_SCREEN_COLUMNS = [
  "画面ID",
  "画面名称",
  "概要",
  "関連機能",
  "ロール",
] as const;

/** markdown 表の 1 行をセルに分ける (太字記号は除く)。 */
export function tableCells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim().replace(/\*\*/g, ""));
}

/**
 * evidence manifest が引用する path の実在 (G8 / G9 / G10 で共用)。repo 外へ出る path は、写す前の元の path で拒否する。
 * `evidencePathExists` (検査4 の凍結表の resolver) が渡されたときは、それだけを使う (layer-gate-transition.md §2)。
 */
export function pathExistsInsideRepo(
  repoRoot: string | undefined,
  path: string,
  evidencePathExists?: (path: string) => boolean,
): boolean {
  if (!repoRoot || !path || isAbsolute(path)) return false;
  const resolved = resolve(repoRoot, path);
  const rel = relative(repoRoot, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  return evidencePathExists ? evidencePathExists(path) : citedPathExists(repoRoot, path);
}
