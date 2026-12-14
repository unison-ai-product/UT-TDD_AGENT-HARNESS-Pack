import { rmSync, writeFileSync } from "node:fs";

export interface TempTreeCleanupDeps {
  collectGarbage?: () => void;
  remove?: (
    path: string,
    options: {
      recursive: true;
      force: true;
      maxRetries: number;
      retryDelay: number;
    },
  ) => void;
}

export function removeTestTree(path: string, deps: TempTreeCleanupDeps = {}): void {
  (deps.remove ?? rmSync)(path, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
}

/** 既存なら何もしない。存在確認を挟まず `wx` で 1 回の書き込みに閉じる。 */
export function writeFileIfAbsent(path: string, data: string): void {
  try {
    writeFileSync(path, data, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}
