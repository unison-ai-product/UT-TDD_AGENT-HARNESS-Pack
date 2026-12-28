/**
 * harness.db CLI maintenance — `ut-tdd db status` / `db rebuild` のロジック (PLAN-L7-45, span ①)。
 *
 * foundation 段階では status = schema/行数の read-only 報告、rebuild = schema 適用 (冪等)。
 * docs/state/logs からの projection 充填は span ② (projection-writer) が `rebuildHarnessDb` で配線する。
 * 本モジュールは充填しない (foundation の rebuild は schema 整備までを deterministic に行う)。
 */
import { existsSync } from "node:fs";
import { HARNESS_DB_TABLES, SCHEMA_VERSION } from "../schema/harness-db.ts";
import {
  defaultHarnessDbPath,
  openHarnessDb,
  openReadOnlyHarnessDb,
  type ReadOnlyHarnessDb,
} from "./index.ts";
import {
  type MigrationResult,
  migrate,
  missingTables,
  rowCounts,
  tableNames,
} from "./migration.ts";

export interface HarnessDbStatus {
  path: string;
  /** DB ファイルが存在するか (status は DB を新規作成しない)。 */
  initialized: boolean;
  schemaVersion: number;
  expectedVersion: number;
  /** registry 宣言 table のうち DB に存在しないもの。 */
  missingTables: string[];
  tableCount: number;
  totalRows: number;
  /** 参照先 (artifact_registry) を欠く trace_edges 件数 (projection 健全性の即時シグナル)。 */
  orphanTraceEdges: number;
  /** `--table-counts` を指定した場合に限り、実在するユーザー表ごとの件数を返す。 */
  tableCounts?: Record<string, number>;
}

function countOrphanTraceEdges(db: Pick<ReadOnlyHarnessDb, "prepare">): number {
  const present = new Set(tableNames(db));
  // 双方の table が無いと JOIN クエリが SQLite error になるため両方の存在を確認する。
  if (!present.has("trace_edges") || !present.has("artifact_registry")) return 0;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM trace_edges
       WHERE from_artifact NOT IN (SELECT artifact_id FROM artifact_registry)
          OR to_artifact NOT IN (SELECT artifact_id FROM artifact_registry)`,
    )
    .get();
  return Number(row?.n ?? 0);
}

/** `ut-tdd db status`: DB を新規作成せず schema/行数を報告する。 */
export function harnessDbStatus(
  repoRoot: string = process.cwd(),
  options: { tableCounts?: boolean } = {},
): HarnessDbStatus {
  const path = defaultHarnessDbPath(repoRoot);
  if (!existsSync(path)) {
    return {
      path,
      initialized: false,
      schemaVersion: 0,
      expectedVersion: SCHEMA_VERSION,
      missingTables: [],
      tableCount: 0,
      totalRows: 0,
      orphanTraceEdges: 0,
      ...(options.tableCounts ? { tableCounts: {} } : {}),
    };
  }
  const db = options.tableCounts
    ? openReadOnlyHarnessDb(path, { repoRoot })
    : openHarnessDb(path, { repoRoot });
  try {
    const tableCounts = options.tableCounts ? userTableRowCounts(db) : undefined;
    const counts = tableCounts ?? rowCounts(db);
    const totalRows = HARNESS_DB_TABLES.reduce((sum, table) => sum + (counts[table.name] ?? 0), 0);
    const status: HarnessDbStatus = {
      path,
      initialized: true,
      schemaVersion: db.userVersion(),
      expectedVersion: SCHEMA_VERSION,
      missingTables: missingTables(db),
      tableCount: tableNames(db).length,
      totalRows,
      orphanTraceEdges: countOrphanTraceEdges(db),
    };
    if (tableCounts) status.tableCounts = tableCounts;
    return status;
  } finally {
    db.close();
  }
}

/** SQLite main schema の通常表のみ数える。存在しない表はキーを作らない。 */
function userTableRowCounts(db: Pick<ReadOnlyHarnessDb, "prepare">): Record<string, number> {
  const names = db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND lower(name) NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));
  return Object.fromEntries(
    names.map((name) => {
      const quotedName = `"${name.replaceAll('"', '""')}"`;
      const row = db.prepare(`SELECT COUNT(*) AS n FROM main.${quotedName}`).get();
      return [name, Number(row?.n ?? 0)];
    }),
  );
}

export interface HarnessDbRebuild {
  path: string;
  migration: MigrationResult;
}

/**
 * `ut-tdd db rebuild` (foundation): DB を開き schema を現行 version まで適用する (冪等)。
 * projection 充填は含まない (span ② で `rebuildHarnessDb` が docs/state/logs を射影する)。
 */
export function ensureHarnessSchema(repoRoot: string = process.cwd()): HarnessDbRebuild {
  const path = defaultHarnessDbPath(repoRoot);
  const db = openHarnessDb(path, { repoRoot });
  try {
    return { path, migration: migrate(db) };
  } finally {
    db.close();
  }
}
