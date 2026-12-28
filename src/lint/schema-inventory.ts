import { createHash } from "node:crypto";
import {
  createIndexSql,
  type IndexDef,
  primaryKeyColumnsOf,
  SQL_IDENTIFIER,
  type TableDef,
  validateTableDef,
} from "../schema/harness-db.ts";
import { analyzeDbConstraintSurplus } from "./db-constraint-surplus.ts";
import { analyzeDbConstraintCoverage, type DbIntrospectionPort } from "./db-projection-coverage.ts";

/** 版ごとの正規 schema (L6 harness-db-schema-inventory)。 */
export interface SchemaManifest {
  version: number;
  tables: readonly TableDef[];
  indexes: readonly IndexDef[];
}

/** migration による退役・再構築の明示記録。current catalog からの消去だけでは承認しない。 */
export interface SchemaTransition {
  fromVersion: number;
  toVersion: number;
  migration: string;
  object: string;
  disposition: "retire" | "rebuild";
  dataPreservation: string;
}

export type SchemaFindingCode =
  | "unknown_version"
  | "manifest_corrupt"
  | "table_missing"
  | "table_unexpected"
  | "column_drift"
  | "constraint_drift"
  | "index_missing"
  | "index_unexpected"
  | "index_shape_drift"
  | "retirement_unapproved"
  | "disposition_mismatch"
  | "transition_ambiguous"
  | "transition_invalid";

export interface SchemaInventoryFinding {
  code: SchemaFindingCode;
  object: string;
  detail: string;
}

export interface SchemaInventoryResult {
  ok: boolean;
  userVersion: number;
  digest: string;
  findings: SchemaInventoryFinding[];
}

export interface SchemaInventoryInput {
  db: DbIntrospectionPort;
  manifests: readonly SchemaManifest[];
  transitions: readonly SchemaTransition[];
}

function digestOf(manifest: SchemaManifest | undefined): string {
  const canonical = manifest
    ? JSON.stringify({
        version: manifest.version,
        tables: [...manifest.tables].sort((a, b) => a.name.localeCompare(b.name)),
        indexes: [...manifest.indexes].sort((a, b) => a.name.localeCompare(b.name)),
      })
    : "";
  return createHash("sha256").update(canonical).digest("hex");
}

function manifestCorrupt(manifest: SchemaManifest): string | undefined {
  if (!Number.isInteger(manifest.version) || manifest.version < 0) return "version";
  for (const table of manifest.tables) {
    try {
      validateTableDef(table);
    } catch (error) {
      return `${table?.name ?? "?"}: ${(error as Error).message}`;
    }
  }
  const names = new Set(manifest.tables.map((table) => table.name));
  for (const index of manifest.indexes) {
    if (!SQL_IDENTIFIER.test(index.name) || !names.has(index.table)) return `index ${index.name}`;
  }
  return undefined;
}

/** partial index の WHERE 句を、空白・括弧・識別子の大小を無視して比較できる形にする (文字列 literal は保持)。 */
function normalizePredicate(text: string): string {
  return text
    .split(/('(?:[^']|'')*')/)
    .map((part, i) => (i % 2 === 1 ? part : part.toLowerCase().replace(/[\s()]/g, "")))
    .join("");
}

function predicateOf(sql: string | undefined): string {
  const match = /\)\s*WHERE\s+(.*)$/is.exec(sql ?? "");
  return match ? `where:${normalizePredicate(match[1] as string)}` : "full";
}

function indexShape(index: IndexDef): string {
  return `${index.columns.join(",")}|${index.unique ? "unique" : "plain"}|${predicateOf(createIndexSql(index))}`;
}

function actualIndexes(db: DbIntrospectionPort): Map<string, { table: string; shape: string }> {
  const out = new Map<string, { table: string; shape: string }>();
  const rows = db
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index'")
    .all()
    .filter((row) => !String(row.name).startsWith("sqlite_"));
  for (const row of rows) {
    const name = String(row.name);
    const listed = db
      .prepare(`PRAGMA index_list(${String(row.tbl_name)})`)
      .all()
      .find((item) => String(item.name) === name);
    const columns = db
      .prepare(`PRAGMA index_xinfo(${name})`)
      .all()
      .filter((item) => Number(item.key ?? 0) === 1)
      .sort((a, b) => Number(a.seqno) - Number(b.seqno))
      .map((item) => {
        if (item.name === null || item.name === undefined) return "(expr)";
        const order = Number(item.desc ?? 0) === 1 ? " DESC" : "";
        const coll = String(item.coll ?? "BINARY").toUpperCase();
        return `${String(item.name)}${order}${coll === "BINARY" ? "" : ` COLLATE ${coll}`}`;
      });
    out.set(name, {
      table: String(row.tbl_name),
      shape: `${columns.join(",")}|${Number(listed?.unique ?? 0) === 1 ? "unique" : "plain"}|${predicateOf(String(row.sql ?? ""))}`,
    });
  }
  return out;
}

/** PK 追加 migration の互換 unique index。PK 制約が実 table に無い場合だけ PK の代替表現として許可する。 */
function isPkCompat(
  name: string,
  actual: { table: string; shape: string },
  input: { manifest: SchemaManifest; actualPk: readonly string[] },
): boolean {
  const { manifest, actualPk } = input;
  const table = manifest.tables.find((item) => item.name === actual.table);
  if (!table) return false;
  const pk = primaryKeyColumnsOf(table);
  if (pk.length !== 1) return false;
  const column = pk[0] as string;
  return (
    name === `idx_${table.name}_${column}_pk_compat` &&
    actual.shape === `${column}|unique|full` &&
    !actualPk.includes(column)
  );
}

function compareIndexes(
  db: DbIntrospectionPort,
  manifest: SchemaManifest,
  findings: SchemaInventoryFinding[],
): Set<string> {
  const pkCompatTables = new Set<string>();
  const actual = actualIndexes(db);
  const expected = new Map(manifest.indexes.map((index) => [index.name, index]));
  for (const [name, def] of expected) {
    const found = actual.get(name);
    if (!found || found.table !== def.table)
      findings.push({ code: "index_missing", object: name, detail: def.table });
    else if (found.shape !== indexShape(def))
      findings.push({
        code: "index_shape_drift",
        object: name,
        detail: `expected ${indexShape(def)}, actual ${found.shape}`,
      });
  }
  for (const [name, found] of actual) {
    if (expected.has(name)) continue;
    const pk = db
      .prepare(`PRAGMA table_info(${found.table})`)
      .all()
      .filter((row) => Number(row.pk ?? 0) > 0)
      .map((row) => String(row.name));
    if (isPkCompat(name, found, { manifest, actualPk: pk })) pkCompatTables.add(found.table);
    else findings.push({ code: "index_unexpected", object: name, detail: found.table });
  }
  return pkCompatTables;
}

function compareTables(input: {
  db: DbIntrospectionPort;
  manifest: SchemaManifest;
  findings: SchemaInventoryFinding[];
  pkCompatTables: ReadonlySet<string>;
}): void {
  const { db, manifest, findings, pkCompatTables } = input;
  const actualNames = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
      .filter((name) => !name.startsWith("sqlite_")),
  );
  const expectedNames = new Set(manifest.tables.map((table) => table.name));
  const present: TableDef[] = [];
  for (const table of manifest.tables) {
    if (!actualNames.has(table.name))
      findings.push({ code: "table_missing", object: table.name, detail: "" });
    else present.push(table);
  }
  for (const name of actualNames)
    if (!expectedNames.has(name))
      findings.push({ code: "table_unexpected", object: name, detail: "" });
  for (const table of present) {
    const actual = new Map(
      db
        .prepare(`PRAGMA table_info(${table.name})`)
        .all()
        .map((row) => [String(row.name), String(row.type).toUpperCase()]),
    );
    for (const column of table.columns)
      if (actual.get(column.name) !== column.type)
        findings.push({
          code: "column_drift",
          object: `${table.name}.${column.name}`,
          detail: `expected ${column.type}, actual ${actual.get(column.name) ?? "missing"}`,
        });
    const declared = new Set(table.columns.map((column) => column.name));
    for (const name of actual.keys())
      if (!declared.has(name))
        findings.push({
          code: "column_drift",
          object: `${table.name}.${name}`,
          detail: "unexpected",
        });
  }
  const constraintFindings = [
    ...analyzeDbConstraintCoverage(db, present).findings,
    ...analyzeDbConstraintSurplus(db, present),
  ];
  for (const item of constraintFindings) {
    // 許可された PK 互換 unique index が PK の代替表現になっている table は PK 制約の不在を許す。
    if (item.constraint === "primary-key" && pkCompatTables.has(item.table)) continue;
    findings.push({
      code: "constraint_drift",
      object: `${item.table}:${item.constraint}`,
      detail: `expected ${item.expected}, actual ${item.actual}`,
    });
  }
}

function checkTransitions(
  input: SchemaInventoryInput,
  userVersion: number,
  findings: SchemaInventoryFinding[],
): void {
  const key = (t: SchemaTransition) => `${t.fromVersion}>${t.toVersion}:${t.object}`;
  const seen = new Map<string, SchemaTransition>();
  for (const t of input.transitions) {
    if (!t.migration?.trim() || !t.dataPreservation?.trim() || t.fromVersion >= t.toVersion)
      findings.push({ code: "transition_invalid", object: key(t), detail: "incomplete record" });
    const prior = seen.get(key(t));
    if (prior && prior.disposition !== t.disposition)
      findings.push({
        code: "transition_ambiguous",
        object: key(t),
        detail: "conflicting disposition",
      });
    seen.set(key(t), t);
  }
  const chain = [...input.manifests]
    .filter((manifest) => manifest.version <= userVersion)
    .sort((a, b) => a.version - b.version);
  for (let i = 1; i < chain.length; i++) {
    const older = chain[i - 1] as SchemaManifest;
    const newer = chain[i] as SchemaManifest;
    const objectNames = (m: SchemaManifest) =>
      new Set([...m.tables.map((table) => table.name), ...m.indexes.map((index) => index.name)]);
    const newerNames = objectNames(newer);
    const olderNames = objectNames(older);
    for (const name of olderNames) {
      const t = seen.get(`${older.version}>${newer.version}:${name}`);
      if (!newerNames.has(name) && t?.disposition !== "retire")
        findings.push({
          code: "retirement_unapproved",
          object: name,
          detail: `${older.version}>${newer.version}`,
        });
    }
    for (const t of input.transitions) {
      if (t.fromVersion !== older.version || t.toVersion !== newer.version) continue;
      const bothSides = olderNames.has(t.object) && newerNames.has(t.object);
      if ((t.disposition === "rebuild") !== bothSides)
        findings.push({ code: "disposition_mismatch", object: key(t), detail: t.disposition });
    }
  }
}

/** DB の user_version / schema を版ごとの manifest と transition record に読み取り専用で照合する。 */
export function inspectHarnessDbSchema(input: SchemaInventoryInput): SchemaInventoryResult {
  const findings: SchemaInventoryFinding[] = [];
  const userVersion = Number(input.db.prepare("PRAGMA user_version").get()?.user_version ?? -1);
  const manifest = input.manifests.find((item) => item.version === userVersion);
  const corrupt = input.manifests.map(manifestCorrupt).find((reason) => reason !== undefined);
  if (corrupt !== undefined)
    findings.push({ code: "manifest_corrupt", object: "manifest", detail: corrupt });
  else if (!manifest)
    findings.push({ code: "unknown_version", object: String(userVersion), detail: "no manifest" });
  else {
    const pkCompatTables = compareIndexes(input.db, manifest, findings);
    compareTables({ db: input.db, manifest, findings, pkCompatTables });
    checkTransitions(input, userVersion, findings);
  }
  return { ok: findings.length === 0, userVersion, digest: digestOf(manifest), findings };
}
