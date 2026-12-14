import type { BigIntStats, Dirent, Stats } from "node:fs";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { open, readdir } from "node:fs/promises";

const byName = (a: Dirent, b: Dirent): number => a.name.localeCompare(b.name);

/** 名前順に並べた entry 一覧 (存在確認を挟まない)。 */
export function sortedDirents(dir: string): Dirent[] {
  return readdirSync(dir, { withFileTypes: true }).sort(byName);
}

export async function sortedDirentsAsync(dir: string): Promise<Dirent[]> {
  return (await readdir(dir, { withFileTypes: true })).sort(byName);
}

/**
 * 同じ fd で内容と stat を一度に取る。`stat(path)` の後に `read(path)` と二度パスを開くと、
 * その間にファイルが差し替わる (TOCTOU)。fd 経由なら検査と利用が同じ実体を指す。
 */
export function readFileWithStat(path: string): { bytes: Buffer; stat: Stats } {
  const fd = openSync(path, "r");
  try {
    return { bytes: readFileSync(fd), stat: fstatSync(fd) };
  } finally {
    closeSync(fd);
  }
}

export function readFileWithBigStat(path: string): { bytes: Buffer; stat: BigIntStats } {
  const fd = openSync(path, "r");
  try {
    return { bytes: readFileSync(fd), stat: fstatSync(fd, { bigint: true }) };
  } finally {
    closeSync(fd);
  }
}

export async function readFileWithStatAsync(path: string): Promise<{ bytes: Buffer; stat: Stats }> {
  const handle = await open(path, "r");
  try {
    return { bytes: await handle.readFile(), stat: await handle.stat() };
  } finally {
    await handle.close();
  }
}

/** 通常ファイルの下位 9 bit の mode と内容の 16 進を、同じ fd から取って "mode:hex" にする。 */
export function modeAndHex(path: string): string {
  const { bytes, stat } = readFileWithStat(path);
  return `${stat.mode & 0o777}:${bytes.toString("hex")}`;
}

export async function modeAndHexAsync(path: string): Promise<string> {
  const { bytes, stat } = await readFileWithStatAsync(path);
  return `${stat.mode & 0o777}:${bytes.toString("hex")}`;
}
