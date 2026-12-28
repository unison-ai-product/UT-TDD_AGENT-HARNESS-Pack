/**
 * AC-012 projection rebuild equivalence comparator (issue #1128).
 *
 * L6: dev/docs/design/harness/L6-function-design/ac012-projection-rebuild-equivalence.md
 * Pure function: never mutates its input and never opens a database.
 * Oracles: CANDIDATE-U-DBREBUILD-001..007.
 */

export type ProjectionValue = null | boolean | number | string | Uint8Array;
export type ProjectionRow = Record<string, ProjectionValue>;

export interface ProjectionTableRows {
  table: string;
  columns: string[];
  primaryKey: string[];
  rows: ProjectionRow[];
  readComplete: boolean;
}

export interface ProjectionSource {
  table: string;
  owner: string;
  sourceRef: string;
  primaryKey: string[];
  rebuildMethod: string;
}

export interface ProjectionRebuildComparisonInput {
  sourceSnapshotIdCanonical: string;
  sourceSnapshotIdBefore: string;
  sourceSnapshotIdRebuilt: string;
  registeredTables: string[];
  sourceMap: ProjectionSource[];
  canonicalRows: ProjectionTableRows[];
  before: ProjectionTableRows[];
  rebuilt: ProjectionTableRows[];
}

export type ProjectionFindingKind =
  | "existing_only"
  | "rebuilt_only"
  | "canonical_only"
  | "database_only"
  | "content_mismatch"
  | "source_unmapped"
  | "source_snapshot_mismatch"
  | "read_failed";

export interface ProjectionRebuildFinding {
  table?: string;
  key?: Record<string, ProjectionValue>;
  kind: ProjectionFindingKind;
  columns?: string[];
  reason?: string;
}

export interface ProjectionRebuildComparison {
  ok: boolean;
  complete: boolean;
  sourceSnapshotId: string;
  comparedTables: string[];
  dbOnlyCount: number;
  findings: ProjectionRebuildFinding[];
}

type SourceName = "canonical" | "before" | "rebuilt";
type Indexed = Map<string, ProjectionRow>;

function valueTag(value: ProjectionValue | undefined): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (value instanceof Uint8Array) return `blob:${Buffer.from(value).toString("hex")}`;
  return `${typeof value}:${String(value)}`;
}

function sameValue(a: ProjectionValue | undefined, b: ProjectionValue | undefined): boolean {
  return valueTag(a) === valueTag(b);
}

function keyOf(row: ProjectionRow, primaryKey: string[]): string {
  return JSON.stringify(primaryKey.map((column) => valueTag(row[column])));
}

function keyRecord(row: ProjectionRow, primaryKey: string[]): Record<string, ProjectionValue> {
  const key: Record<string, ProjectionValue> = {};
  for (const column of primaryKey) key[column] = row[column] ?? null;
  return key;
}

function countByTable(entries: readonly { table: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { table } of entries) counts.set(table, (counts.get(table) ?? 0) + 1);
  return counts;
}

function unmapped(table: string | undefined, reason: string): ProjectionRebuildFinding {
  return table === undefined
    ? { kind: "source_unmapped", reason }
    : { kind: "source_unmapped", table, reason };
}

/** Axis (a)(b)(e): registry / source map / each source's table-set agreement. */
function checkTableSets(
  input: ProjectionRebuildComparisonInput,
  findings: ProjectionRebuildFinding[],
): Set<string> {
  const registered = countByTable(input.registeredTables.map((table) => ({ table })));
  const sets: Array<[string, Map<string, number>]> = [
    ["sourceMap", countByTable(input.sourceMap)],
    ["canonical", countByTable(input.canonicalRows)],
    ["before", countByTable(input.before)],
    ["rebuilt", countByTable(input.rebuilt)],
  ];
  const bad = new Set<string>();
  for (const [table, count] of registered) {
    if (count > 1) {
      bad.add(table);
      findings.push(unmapped(table, "registered table is duplicated"));
    }
  }
  for (const [name, counts] of sets) {
    for (const [table, count] of counts) {
      if (!registered.has(table)) {
        bad.add(table);
        findings.push(unmapped(table, `${name} has an unregistered table`));
      } else if (count > 1) {
        bad.add(table);
        findings.push(unmapped(table, `${name} has a duplicate table entry`));
      }
    }
    for (const table of registered.keys()) {
      if (!counts.has(table)) {
        bad.add(table);
        findings.push(unmapped(table, `${name} is missing the registered table`));
      }
    }
  }
  return bad;
}

function checkSourceFields(
  input: ProjectionRebuildComparisonInput,
  findings: ProjectionRebuildFinding[],
): Set<string> {
  const bad = new Set<string>();
  for (const source of input.sourceMap) {
    const missing: string[] = (["owner", "sourceRef", "rebuildMethod"] as const).filter(
      (field) => source[field].trim() === "",
    );
    if (source.primaryKey.length === 0) missing.push("primaryKey");
    if (missing.length === 0) continue;
    bad.add(source.table);
    findings.push(unmapped(source.table, `source map lacks ${missing.join(", ")}`));
  }
  return bad;
}

function checkSnapshots(
  input: ProjectionRebuildComparisonInput,
  findings: ProjectionRebuildFinding[],
): void {
  const ids = [
    input.sourceSnapshotIdCanonical,
    input.sourceSnapshotIdBefore,
    input.sourceSnapshotIdRebuilt,
  ];
  const identical = ids.every((id) => id === ids[0]);
  if (ids.some((id) => id === "") || !identical) {
    findings.push({
      kind: "source_snapshot_mismatch",
      reason: "canonical/before/rebuilt snapshot IDs must be non-empty and identical",
    });
  }
}

function indexRows(table: ProjectionTableRows, primaryKey: string[]): Indexed | undefined {
  const indexed: Indexed = new Map();
  for (const row of table.rows) {
    const key = keyOf(row, primaryKey);
    if (indexed.has(key)) return undefined;
    indexed.set(key, row);
  }
  return indexed;
}

function firstByTable(entries: readonly ProjectionTableRows[]): Map<string, ProjectionTableRows> {
  const byTable = new Map<string, ProjectionTableRows>();
  for (const entry of entries) if (!byTable.has(entry.table)) byTable.set(entry.table, entry);
  return byTable;
}

interface Triple {
  canonical: ProjectionTableRows;
  before: ProjectionTableRows;
  rebuilt: ProjectionTableRows;
}

function declaredPrimaryKey(
  input: ProjectionRebuildComparisonInput,
  table: string,
): string[] | undefined {
  const entries = input.sourceMap.filter((source) => source.table === table);
  return entries.length === 1 ? entries[0]?.primaryKey : undefined;
}

/**
 * Read-completeness, declared-PK agreement and PK uniqueness for every source present,
 * independent of source-map defects. Returns the indexes when all three are usable.
 */
function readTriple(
  triple: Partial<Triple>,
  declaredPk: string[] | undefined,
  findings: ProjectionRebuildFinding[],
): Record<SourceName, Indexed> | undefined {
  const indexes: Partial<Record<SourceName, Indexed>> = {};
  let usable = true;
  for (const name of ["canonical", "before", "rebuilt"] as const) {
    const rows = triple[name];
    if (!rows) {
      usable = false;
      continue;
    }
    if (!rows.readComplete) {
      usable = false;
      findings.push({ kind: "read_failed", table: rows.table, reason: `${name} read incomplete` });
      continue;
    }
    if (!declaredPk || JSON.stringify(rows.primaryKey) !== JSON.stringify(declaredPk)) {
      usable = false;
      findings.push({
        kind: "read_failed",
        table: rows.table,
        reason: `${name} primary key does not match the declared source map primary key`,
      });
      continue;
    }
    const indexed = indexRows(rows, declaredPk);
    if (indexed === undefined) {
      usable = false;
      findings.push({
        kind: "read_failed",
        table: rows.table,
        reason: `${name} has duplicate primary key rows`,
      });
      continue;
    }
    indexes[name] = indexed;
  }
  return usable ? (indexes as Record<SourceName, Indexed>) : undefined;
}

function differingColumns(rows: Array<ProjectionRow | undefined>): string[] {
  const names = new Set<string>();
  for (const row of rows) for (const column of Object.keys(row ?? {})) names.add(column);
  return [...names]
    .filter((column) => !rows.every((row) => sameValue(rows[0]?.[column], row?.[column])))
    .sort();
}

function presenceKind(
  c: boolean,
  b: boolean,
  r: boolean,
): Exclude<ProjectionFindingKind, "content_mismatch"> | undefined {
  const bits = `${c ? 1 : 0}${b ? 1 : 0}${r ? 1 : 0}`;
  const map: Record<string, ProjectionFindingKind> = {
    "100": "canonical_only",
    "010": "existing_only",
    "001": "rebuilt_only",
    "110": "existing_only",
    "101": "rebuilt_only",
    "011": "database_only",
  };
  return map[bits] as Exclude<ProjectionFindingKind, "content_mismatch"> | undefined;
}

function compareTable(
  triple: Triple,
  indexes: Record<SourceName, Indexed>,
  findings: ProjectionRebuildFinding[],
): number {
  const primaryKey = triple.canonical.primaryKey;
  const keys = new Set([
    ...indexes.canonical.keys(),
    ...indexes.before.keys(),
    ...indexes.rebuilt.keys(),
  ]);
  let dbOnly = 0;
  for (const key of [...keys].sort()) {
    const c = indexes.canonical.get(key);
    const b = indexes.before.get(key);
    const r = indexes.rebuilt.get(key);
    const sample = (c ?? b ?? r) as ProjectionRow;
    const keyValue = keyRecord(sample, primaryKey);
    if (b && !c) dbOnly += 1;
    const kind = presenceKind(c !== undefined, b !== undefined, r !== undefined);
    if (kind) {
      findings.push({ table: triple.canonical.table, key: keyValue, kind });
      continue;
    }
    const columns = differingColumns([c, b, r]);
    if (columns.length > 0) {
      findings.push({
        table: triple.canonical.table,
        key: keyValue,
        kind: "content_mismatch",
        columns,
      });
    }
  }
  return dbOnly;
}

/** Compare canonical / existing / independently rebuilt projection rows (AC-012). */
export function compareProjectionRebuildRows(
  input: ProjectionRebuildComparisonInput,
): ProjectionRebuildComparison {
  const findings: ProjectionRebuildFinding[] = [];
  const badTables = checkTableSets(input, findings);
  for (const table of checkSourceFields(input, findings)) badTables.add(table);
  checkSnapshots(input, findings);

  const canonical = firstByTable(input.canonicalRows);
  const before = firstByTable(input.before);
  const rebuilt = firstByTable(input.rebuilt);
  const comparedTables: string[] = [];
  let dbOnlyCount = 0;
  for (const table of [...new Set(input.registeredTables)].sort()) {
    const triple = {
      canonical: canonical.get(table),
      before: before.get(table),
      rebuilt: rebuilt.get(table),
    };
    const indexes = readTriple(triple, declaredPrimaryKey(input, table), findings);
    if (!indexes || badTables.has(table)) continue;
    const complete = triple as Triple;
    comparedTables.push(table);
    dbOnlyCount += compareTable(complete, indexes, findings);
  }

  const structural = findings.some((f) =>
    ["source_unmapped", "source_snapshot_mismatch", "read_failed"].includes(f.kind),
  );
  const complete = !structural;
  return {
    ok: complete && findings.length === 0 && dbOnlyCount === 0,
    complete,
    sourceSnapshotId: input.sourceSnapshotIdCanonical,
    comparedTables,
    dbOnlyCount,
    findings,
  };
}
