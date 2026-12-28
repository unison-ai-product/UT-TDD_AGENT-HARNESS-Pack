/**
 * エピソード退避が使う `memory_entries` の行操作 (memory.md §4.2「DB 操作の port」、issue #963)。
 * memory 側は state-db を import しないので、SQL はここに閉じ、CLI の composition root が注入する。
 */
import { lstatSync } from "node:fs";
import type { MemoryArchiveDbPort } from "../memory/service.ts";
import { SCHEMA_VERSION } from "../schema/harness-db.ts";
import {
  defaultHarnessDbPath,
  openHarnessDb,
  openReadOnlyHarnessDb,
  type ReadOnlyHarnessDb,
} from "./index.ts";
import { runSqliteTransaction } from "./sqlite-transaction.ts";

const ROW_SQL = "SELECT source_path, content_hash FROM memory_entries WHERE memory_id = ?";
const TABLE_SQL = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'";

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function hasCurrentSchema(db: ReadOnlyHarnessDb): boolean {
  return db.userVersion() === SCHEMA_VERSION && db.prepare(TABLE_SQL).get() !== undefined;
}

/** `<repoRoot>/.ut-tdd/harness.db` に束縛した port。開くのは呼ばれたときだけで、新しい DB は作らない。 */
export function createMemoryArchiveDbPort(repoRoot: string): MemoryArchiveDbPort {
  const path = defaultHarnessDbPath(repoRoot);
  return {
    inspectEntry({ memoryId, sourcePath, contentHash }) {
      if (!isRegularFile(path)) return { status: "schema_unready" };
      const db = openReadOnlyHarnessDb(path, { repoRoot });
      try {
        if (!hasCurrentSchema(db)) return { status: "schema_unready" };
        const row = db.prepare(ROW_SQL).get(memoryId);
        if (!row) return { status: "row_absent" };
        const matches = row.source_path === sourcePath && row.content_hash === contentHash;
        return { status: matches ? "match" : "row_mismatch" };
      } finally {
        db.close();
      }
    },
    deleteEntryRow({ memoryId, sourcePath }) {
      if (!isRegularFile(path)) throw new Error("memory_archive_db_missing");
      const db = openHarnessDb(path, { repoRoot });
      try {
        return runSqliteTransaction(db, () => {
          const args = [memoryId, sourcePath];
          const where = "FROM memory_entries WHERE memory_id = ? AND source_path = ?";
          const deleted = db.prepare(`SELECT 1 ${where}`).all(...args).length;
          db.prepare(`DELETE ${where}`).run(...args);
          return { deleted };
        });
      } finally {
        db.close();
      }
    },
  };
}
