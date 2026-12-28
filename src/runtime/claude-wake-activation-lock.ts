import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, toNamespacedPath } from "node:path";

const WAIT_LIMIT_MS = 2_000;
const SQLITE_BUSY = 5;
const nodeRequire = createRequire(import.meta.url);

interface LockDatabase {
  exec(sql: string): void;
  close(): void;
}

function openLockDatabase(path: string): LockDatabase {
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (path: string, options: { timeout: number }) => LockDatabase;
  };
  return new DatabaseSync(path, { timeout: WAIT_LIMIT_MS });
}

/** errcode は拡張 code なので、下位 8 bit の基本 code で比べる。 */
function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | undefined)?.errcode;
  return typeof code === "number" && (code & 0xff) === SQLITE_BUSY;
}

/**
 * 受信の登録を root ごとに 1 つずつ行う。順番が来なければ `run` を呼ばず `busy` を返す。
 * 空の SQLite file の書き込み lock を使う。lock は OS が持つので、process がどの時点で
 * 終わっても外れ、残った file は次の登録を止めない。file には何も書かない。
 */
export function withClaudeWakeActivationLock<T>(root: string, run: () => T, busy: T): T {
  const canonicalRoot = realpathSync(resolve(root));
  const lockPath = toNamespacedPath(`${canonicalRoot}.activation.db`);
  const database = openLockDatabase(lockPath);
  try {
    try {
      database.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (isBusy(error)) return busy;
      throw error;
    }
    return run();
  } finally {
    database.close();
  }
}
