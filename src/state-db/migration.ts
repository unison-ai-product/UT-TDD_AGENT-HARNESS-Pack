/**
 * harness.db migration — registry-driven DDL 適用 + user_version 管理 (PLAN-L7-45, span ①)。
 *
 * physical-data.md は migration/version 方式を明示しないため、SQLite 標準の `PRAGMA user_version`
 * で schema バージョンを追跡する (専用 schema table を増やさない最小設計、単一正本 = harness-db.ts)。
 * DDL は `CREATE TABLE/INDEX IF NOT EXISTS` で冪等。同 DB に複数回適用しても安全 (deterministic)。
 */

import type { ColumnDef } from "../schema/harness-db.ts";
import {
  assertSqlIdentifier,
  createIndexSql,
  createTableSql,
  HARNESS_DB_INDEXES,
  HARNESS_DB_TABLE_BY_NAME,
  HARNESS_DB_TABLES,
  SCHEMA_VERSION,
  schemaDdl,
} from "../schema/harness-db.ts";
import type { HarnessDb, ReadOnlyHarnessDb } from "./index.ts";
import { runSqliteTransaction } from "./sqlite-transaction.ts";

export interface MigrationResult {
  /** 適用前の user_version。 */
  fromVersion: number;
  /** 適用後の user_version (= SCHEMA_VERSION)。 */
  toVersion: number;
  /** 実際に DDL を適用したか (既に最新なら false)。 */
  applied: boolean;
  /** 適用後に存在する table 名 (昇順)。 */
  tables: string[];
}

/** DB に存在する table 名を昇順で返す。 */
export function tableNames(db: Pick<HarnessDb, "prepare">): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all();
  return rows.map((r) => String(r.name));
}

function columnNames(db: HarnessDb, table: string): Set<string> {
  assertSqlIdentifier(table);
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((r) => String(r.name)));
}

function tablePrimaryKeyColumns(db: HarnessDb, table: string): Set<string> {
  assertSqlIdentifier(table);
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(rows.filter((r) => Number(r.pk ?? 0) > 0).map((r) => String(r.name)));
}

function addColumnSql(table: string, column: ColumnDef): string {
  assertSqlIdentifier(table);
  assertSqlIdentifier(column.name);
  return `ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`;
}

function primaryKeyCompatibilityIndexName(table: string, column: string): string {
  const indexName = `idx_${table}_${column}_pk_compat`;
  assertSqlIdentifier(indexName);
  return indexName;
}

function addMissingPrimaryKeyCompatibility(db: HarnessDb, table: string, column: ColumnDef): void {
  db.exec(addColumnSql(table, { ...column, primaryKey: false }));
  const indexName = primaryKeyCompatibilityIndexName(table, column.name);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${indexName} ON ${table} (${column.name})`);
}

function addMissingColumns(db: HarnessDb): number {
  const present = new Set(tableNames(db));
  let added = 0;
  for (const table of HARNESS_DB_TABLES) {
    if (!present.has(table.name)) continue;
    const columns = columnNames(db, table.name);
    for (const column of table.columns) {
      if (columns.has(column.name)) continue;
      if (column.primaryKey) {
        addMissingPrimaryKeyCompatibility(db, table.name, column);
      } else {
        db.exec(addColumnSql(table.name, column));
      }
      columns.add(column.name);
      added += 1;
    }
  }
  return added;
}

function ensurePrimaryKeyCompatibilityIndexes(db: HarnessDb): void {
  const present = new Set(tableNames(db));
  for (const table of HARNESS_DB_TABLES) {
    if (!present.has(table.name)) continue;
    const columns = columnNames(db, table.name);
    const actualPrimaryKeys = tablePrimaryKeyColumns(db, table.name);
    for (const column of table.columns) {
      if (!column.primaryKey || !columns.has(column.name) || actualPrimaryKeys.has(column.name)) {
        continue;
      }
      const indexName = primaryKeyCompatibilityIndexName(table.name, column.name);
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${indexName} ON ${table.name} (${column.name})`);
    }
  }
}

function rebuildVersion26ProjectionTables(db: HarnessDb, fromVersion: number): boolean {
  if (fromVersion >= 26) return false;
  const present = new Set(tableNames(db));
  const rebuild = [
    "document_scale_profile_reviews",
    "document_scale_profile_entries",
    "document_catalog_entries",
  ];
  let changed = false;
  for (const table of rebuild) {
    if (!present.has(table)) continue;
    assertSqlIdentifier(table);
    db.exec(`DROP TABLE ${table}`);
    changed = true;
  }
  return changed;
}

function rebuildVersion30ProjectionTables(db: HarnessDb, fromVersion: number): boolean {
  if (fromVersion >= 30) return false;
  if (!tableNames(db).includes("vmodel_item_target_edges")) return false;
  db.exec("DROP TABLE vmodel_item_target_edges");
  return true;
}

const VERSION32_TARGET_TABLES = [
  { name: "vmodel_source_target_edges", kindColumn: "target_type" },
  { name: "vmodel_item_target_edges", kindColumn: "target_kind" },
] as const;

function normalizedTableSql(sql: string): string {
  return sql
    .replace(/\bIF NOT EXISTS\b/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function tableSql(db: HarnessDb, table: string): string {
  return String(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql ??
      "",
  );
}

function version32TargetTableDdl(table: string, kindColumn: string) {
  const definition = HARNESS_DB_TABLE_BY_NAME.get(table);
  if (!definition) throw new Error(`schema registry missing table: ${table}`);
  const currentSql = createTableSql(definition);
  const kinds = "'artifact_family', 'artifact_path', 'target_slot'";
  const legacySql = currentSql.replace(`IN (${kinds})`, `IN ('plan_alias', ${kinds})`);
  if (legacySql === currentSql)
    throw new Error(`schema registry missing v32 target kind CHECK: ${table}.${kindColumn}`);
  return { currentSql, legacySql };
}

function assertNoUnknownTableDependencies(db: HarnessDb, table: string): void {
  const indexes = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
    .all(table);
  for (const index of indexes) {
    const name = String(index.name);
    if (name.startsWith("sqlite_")) continue;
    const definition = HARNESS_DB_INDEXES.find(
      (item) => item.name === name && item.table === table,
    );
    if (
      !definition ||
      normalizedTableSql(String(index.sql ?? "")) !== normalizedTableSql(createIndexSql(definition))
    ) {
      throw new Error(`cannot rebuild ${table}; unsupported dependent index: ${name}`);
    }
  }

  const triggers = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name")
    .all(table);
  if (triggers.length > 0)
    throw new Error(
      `cannot rebuild ${table}; unsupported dependent trigger: ${String(triggers[0]?.name)}`,
    );

  const identifier = new RegExp(`\\b${table}\\b`, "i");
  const views = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'view' ORDER BY name")
    .all()
    .filter((view) => identifier.test(String(view.sql ?? "")));
  if (views.length > 0)
    throw new Error(
      `cannot rebuild ${table}; unsupported dependent view: ${String(views[0]?.name)}`,
    );

  for (const sourceTable of tableNames(db)) {
    if (sourceTable === table) continue;
    const inbound = db
      .prepare(`PRAGMA foreign_key_list("${sourceTable.replaceAll('"', '""')}")`)
      .all()
      .find((foreignKey) => String(foreignKey.table).toLowerCase() === table.toLowerCase());
    if (inbound)
      throw new Error(`cannot rebuild ${table}; inbound foreign key from ${sourceTable}`);
  }
}

/**
 * v32 removes the retired PLAN_ALIAS enum value from the two active V-model target edge tables.
 * Only the exact known v30/v31 legacy definitions are rebuilt. Any other table-shape drift fails
 * closed instead of being hidden by a registry-driven replacement.
 */
function rebuildVersion32TargetTables(db: HarnessDb, fromVersion: number): boolean {
  if (fromVersion >= 32) return false;
  const rebuild: { name: string }[] = [];
  for (const { name, kindColumn } of VERSION32_TARGET_TABLES) {
    const actualSql = tableSql(db, name);
    if (!actualSql) continue;
    const { currentSql, legacySql } = version32TargetTableDdl(name, kindColumn);
    const actualNormalized = normalizedTableSql(actualSql);
    if (actualNormalized === normalizedTableSql(currentSql)) continue;
    if (actualNormalized !== normalizedTableSql(legacySql))
      throw new Error(`unsupported legacy schema for v32 migration: ${name}`);

    const legacyRows = db
      .prepare(`SELECT COUNT(*) AS count FROM ${name} WHERE ${kindColumn} = 'plan_alias'`)
      .get();
    if (Number(legacyRows?.count ?? 0) > 0) {
      throw new Error(
        `cannot preserve retired plan_alias rows in ${name}; rebuild from canonical V-model sources`,
      );
    }

    assertNoUnknownTableDependencies(db, name);
    rebuild.push({ name });
  }

  for (const { name } of rebuild) {
    const temporary = `__v32_${name}`;
    assertSqlIdentifier(temporary);
    if (tableNames(db).includes(temporary))
      throw new Error(`temporary migration table already exists: ${temporary}`);
    const definition = HARNESS_DB_TABLE_BY_NAME.get(name);
    if (!definition) throw new Error(`schema registry missing table: ${name}`);
    const temporaryDdl = createTableSql({ ...definition, name: temporary }).replace(
      "CREATE TABLE IF NOT EXISTS",
      "CREATE TABLE",
    );
    db.exec(temporaryDdl);
    const columns = definition.columns.map((column) => column.name);
    const columnList = columns.join(", ");
    db.exec(`INSERT INTO ${temporary} (${columnList}) SELECT ${columnList} FROM ${name}`);
    db.exec(`DROP TABLE ${name}`);
    db.exec(`ALTER TABLE ${temporary} RENAME TO ${name}`);
  }
  return rebuild.length > 0;
}

/**
 * schema を現行 SCHEMA_VERSION まで適用する。
 * user_version < SCHEMA_VERSION のときのみ DDL を流し、適用後に user_version を更新する。
 * 冪等 (既に最新なら applied=false で no-op)。
 */
export function migrate(db: HarnessDb): MigrationResult {
  return runSqliteTransaction(
    db,
    () => {
      const fromVersion = db.userVersion();
      const rebuiltProjectionTables = rebuildVersion26ProjectionTables(db, fromVersion);
      const rebuiltIssueTargetTable = rebuildVersion30ProjectionTables(db, fromVersion);
      const rebuiltVersion32TargetTables = rebuildVersion32TargetTables(db, fromVersion);
      // v31 は旧 CHECK を持つ投影表を再作成し、行は source から再投影する。
      if (fromVersion < 31) db.exec("DROP TABLE IF EXISTS document_scale_profile_entries");
      const ddls = schemaDdl();
      for (const ddl of ddls.filter((s) => s.startsWith("CREATE TABLE"))) db.exec(ddl);
      const addedColumns = addMissingColumns(db);
      ensurePrimaryKeyCompatibilityIndexes(db);
      for (const ddl of ddls.filter((s) => s.startsWith("CREATE INDEX"))) db.exec(ddl);
      if (fromVersion < SCHEMA_VERSION) db.setUserVersion(SCHEMA_VERSION);
      const toVersion = fromVersion > SCHEMA_VERSION ? fromVersion : SCHEMA_VERSION;
      return {
        fromVersion,
        toVersion,
        applied:
          fromVersion < SCHEMA_VERSION ||
          addedColumns > 0 ||
          rebuiltProjectionTables ||
          rebuiltIssueTargetTable ||
          rebuiltVersion32TargetTables,
        tables: tableNames(db),
      };
    },
    { beginMode: "deferred" },
  );
}

/** registry が宣言する全 table が DB に存在するか検査する (status 用)。 */
export function missingTables(db: Pick<HarnessDb, "prepare">): string[] {
  const present = new Set(tableNames(db));
  return HARNESS_DB_TABLES.map((t) => t.name).filter((name) => !present.has(name));
}

/** table 名 → 行数 (status 用、registry 宣言 table のみ)。 */
export function rowCounts(db: Pick<ReadOnlyHarnessDb, "prepare">): Record<string, number> {
  const counts: Record<string, number> = {};
  const present = new Set(tableNames(db));
  for (const table of HARNESS_DB_TABLES) {
    if (!present.has(table.name)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table.name}`).get();
    counts[table.name] = Number(row?.n ?? 0);
  }
  return counts;
}

export { HARNESS_DB_TABLE_BY_NAME, SCHEMA_VERSION };
