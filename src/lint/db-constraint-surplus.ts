import { createTableSql, type TableDef } from "../schema/harness-db.ts";
import {
  actualForeignKeys,
  checkClauses,
  type DbConstraintCoverageFinding,
  type DbIntrospectionPort,
  expectedForeignKeys,
  setDiff,
} from "./db-projection-coverage.ts";

/** manifest に無い余分な制約 (NOT NULL / UNIQUE 制約 / CHECK / FK) を実 DB 側から逆方向に検出する。 */
export function analyzeDbConstraintSurplus(
  db: DbIntrospectionPort,
  tables: readonly TableDef[],
): DbConstraintCoverageFinding[] {
  const findings: DbConstraintCoverageFinding[] = [];
  const surplus = (
    table: string,
    constraint: DbConstraintCoverageFinding["constraint"],
    actual: string,
  ) => findings.push({ table, constraint, expected: "none", actual });
  for (const table of tables) {
    const info = db.prepare(`PRAGMA table_info(${table.name})`).all();
    const declaredNotNull = new Set(table.columns.filter((c) => c.notNull).map((c) => c.name));
    for (const row of info)
      if (Number(row.notnull ?? 0) === 1 && !declaredNotNull.has(String(row.name)))
        surplus(table.name, "not-null", String(row.name));
    const declaredUnique = (table.unique ?? []).map((columns) => columns.join(",")).sort();
    const constraintUnique = db
      .prepare(`PRAGMA index_list(${table.name})`)
      .all()
      .filter((row) => String(row.origin ?? "") === "u")
      .map((row) =>
        db
          .prepare(`PRAGMA index_info(${String(row.name)})`)
          .all()
          .sort((left, right) => Number(left.seqno) - Number(right.seqno))
          .map((column) => String(column.name))
          .join(","),
      )
      .sort();
    for (const extra of setDiff(constraintUnique, declaredUnique))
      surplus(table.name, "unique", extra);
    for (const extra of setDiff(actualForeignKeys(db, table.name), expectedForeignKeys(table)))
      surplus(table.name, "foreign-key", extra);
    const schemaRow = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table.name);
    for (const extra of setDiff(
      checkClauses(String(schemaRow?.sql ?? "")),
      checkClauses(createTableSql(table)),
    ))
      surplus(table.name, "check", extra);
  }
  return findings;
}
