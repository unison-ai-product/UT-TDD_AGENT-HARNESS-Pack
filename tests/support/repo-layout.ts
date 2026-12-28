import { posix } from "node:path";

/**
 * この file の root 相対の置き場 (#2237)。配置移動の codemod は root 相対の path 参照を
 * 書き換えるので、この値は移動の前後どちらでも実際の置き場と一致する。
 */
export const HELPER_PATH = "dev/tests/support/repo-layout.ts";

/** root 相対の fromFile から root 相対の rootPath を指す相対 module specifier を返す。 */
export function specifierFrom(fromFile: string, rootPath: string): string {
  const relative = posix.relative(posix.dirname(fromFile), rootPath);
  return relative.startsWith("../") ? relative : `./${relative}`;
}

/**
 * root 相対の rootPath にある module を読み込む。import はこの file を起点に解決されるため、
 * 呼び出し側は自分の置き場に依存しない root 相対の logical path ("src/x.ts") を書ける。
 */
export function importRepoModule<T = unknown>(rootPath: string): Promise<T> {
  return import(/* @vite-ignore */ specifierFrom(HELPER_PATH, rootPath)) as Promise<T>;
}

/**
 * 絶対 path の absPath が root 相対の selfPath で終わることを確かめ、その root を返す。
 * selfPath は呼び出し側の literal (codemod が書き換える) なので、移動の前後で root が一致する。
 */
export function repoRootFrom(absPath: string | undefined, selfPath: string): string {
  const normalized = (absPath ?? "").replaceAll("\\", "/");
  const suffix = `/${selfPath}`;
  if (!normalized.endsWith(suffix)) {
    throw new Error(`repoRootFrom: ${String(absPath)} does not end with ${suffix}`);
  }
  return normalized.slice(0, -suffix.length);
}
