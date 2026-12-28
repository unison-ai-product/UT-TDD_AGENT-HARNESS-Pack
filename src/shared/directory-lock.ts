import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

/**
 * directory を `mkdir` で取る排他 lock。中の `owner-<n>.json` が持ち主で、最大の n が今の持ち主である。
 * 同じ host で持ち主の process が死んでいるときだけ、`owner-<n+1>.json` を排他作成して引き継ぐ。
 * 持ち主を確かめられない lock (記録が無い・読めない・別の host) は奪わない。
 */
interface LockOwner {
  readonly pid: number;
  readonly host: string;
}

export class DirectoryLockBusyError extends Error {
  readonly holder: LockOwner | null;
  constructor(path: string, holder: LockOwner | null) {
    super(
      holder
        ? `${path} (holder pid=${holder.pid} host=${holder.host})`
        : `${path} (holder unknown; confirm that no other run is active, then remove this directory)`,
    );
    this.name = "DirectoryLockBusyError";
    this.holder = holder;
  }
}

const OWNER_FILE = /^owner-(\d+)\.json$/;
const ownerPath = (path: string, index: number): string => join(path, `owner-${index}.json`);
const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH 以外 (EPERM など) は、生きているか確かめられないので奪わない。
    return errorCode(error) !== "ESRCH";
  }
}

function ownerIndexes(path: string): number[] {
  return readdirSync(path)
    .map((name) => OWNER_FILE.exec(name)?.[1])
    .filter((index) => index !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
}

function readOwner(path: string): { index: number; raw: string; owner: LockOwner } | null {
  try {
    const index = ownerIndexes(path).at(-1);
    if (index === undefined) return null;
    const raw = readFileSync(ownerPath(path, index), "utf8");
    const { pid, host } = JSON.parse(raw) as Partial<LockOwner>;
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0 || typeof host !== "string") return null;
    return { index, raw, owner: { pid: pid as number, host } };
  } catch {
    return null;
  }
}

function writeOwner(path: string, index: number): void {
  const record = { pid: process.pid, host: hostname(), token: randomUUID() };
  writeFileSync(ownerPath(path, index), `${JSON.stringify(record)}\n`, { flag: "wx" });
}

function takeOverDeadLock(path: string): void {
  const seen = readOwner(path);
  if (!seen || seen.owner.host !== hostname() || processAlive(seen.owner.pid))
    throw new DirectoryLockBusyError(path, seen?.owner ?? null);
  const next = seen.index + 1;
  try {
    writeOwner(path, next);
  } catch (error) {
    // 別の process が先に引き継いだか、引き継いで解放した。
    if (errorCode(error) === "EEXIST" || errorCode(error) === "ENOENT")
      throw new DirectoryLockBusyError(path, readOwner(path)?.owner ?? null);
    throw error;
  }
  // 読んでから作るまでに lock が取り直されていれば、token が違うので手を引く。
  let current: string | null = null;
  try {
    current = readFileSync(ownerPath(path, seen.index), "utf8");
  } catch {
    // 読めなければ同じ lock と確かめられない。
  }
  if (current === seen.raw) return;
  rmSync(ownerPath(path, next), { force: true });
  throw new DirectoryLockBusyError(path, readOwner(path)?.owner ?? null);
}

/** 取れなければ `DirectoryLockBusyError`。それ以外の mkdir の失敗は元の error のまま投げる。 */
export function acquireDirectoryLock(path: string): void {
  try {
    mkdirSync(path);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    takeOverDeadLock(path);
    return;
  }
  try {
    writeOwner(path, 0);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
}

/** 古い記録から消す。途中を見た process に、死んだ持ち主を最新と読ませないため。 */
export function releaseDirectoryLock(path: string): void {
  for (const index of ownerIndexes(path)) rmSync(ownerPath(path, index));
  rmdirSync(path);
}
