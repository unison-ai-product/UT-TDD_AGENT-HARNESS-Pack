import { describe, expect, it } from "vitest";
import {
  inspectHarnessDbSchema,
  type SchemaInventoryInput,
  type SchemaManifest,
  type SchemaTransition,
} from "../src/lint/schema-inventory.ts";
import {
  HARNESS_DB_INDEXES,
  HARNESS_DB_TABLES,
  SCHEMA_VERSION,
} from "../src/schema/harness-db.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { migrate } from "../src/state-db/migration.ts";

const current: SchemaManifest = {
  version: SCHEMA_VERSION,
  tables: HARNESS_DB_TABLES,
  indexes: HARNESS_DB_INDEXES,
};

function freshDb() {
  const db = openHarnessDb(":memory:");
  migrate(db);
  return db;
}

function input(db: ReturnType<typeof freshDb>, extra: Partial<SchemaInventoryInput> = {}) {
  return { db, manifests: [current], transitions: [], ...extra };
}

const codes = (result: ReturnType<typeof inspectHarnessDbSchema>) =>
  result.findings.map((finding) => `${finding.code}:${finding.object}`);

describe("inspectHarnessDbSchema (AC-036 / #1128)", () => {
  it("CANDIDATE-U-SCHEMA-INVENTORY-001: migrated DB matches the manifest, deterministic digest", () => {
    const db = freshDb();
    const a = inspectHarnessDbSchema(input(db));
    const b = inspectHarnessDbSchema(input(db));
    expect(a.findings).toEqual([]);
    expect(a.ok).toBe(true);
    expect(a.digest).toBe(b.digest);
    expect(a.userVersion).toBe(SCHEMA_VERSION);
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-002: dropped table / extra table / dropped index / extra column are findings", () => {
    const db = freshDb();
    const victim = HARNESS_DB_TABLES.find(
      (t) => !HARNESS_DB_INDEXES.some((i) => i.table === t.name),
    ) as (typeof HARNESS_DB_TABLES)[number];
    const indexed = HARNESS_DB_INDEXES[0] as (typeof HARNESS_DB_INDEXES)[number];
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`DROP TABLE ${victim.name}`);
    db.exec("CREATE TABLE rogue_table (x TEXT)");
    db.exec(`DROP INDEX ${indexed.name}`);
    const result = inspectHarnessDbSchema(input(db));
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        `table_missing:${victim.name}`,
        "table_unexpected:rogue_table",
        `index_missing:${indexed.name}`,
      ]),
    );
    const db2 = freshDb();
    db2.exec(`ALTER TABLE ${indexed.table} ADD COLUMN rogue_col TEXT`);
    expect(codes(inspectHarnessDbSchema(input(db2)))).toContain(
      `column_drift:${indexed.table}.rogue_col`,
    );
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-003: autoindex is ignored; an arbitrary extra index is drift", () => {
    const db = freshDb();
    expect(inspectHarnessDbSchema(input(db)).ok).toBe(true);
    const indexed = HARNESS_DB_INDEXES[0] as (typeof HARNESS_DB_INDEXES)[number];
    db.exec(`CREATE INDEX idx_rogue ON ${indexed.table}(${indexed.columns[0]})`);
    expect(codes(inspectHarnessDbSchema(input(db)))).toContain("index_unexpected:idx_rogue");
  });

  const prev: SchemaManifest = {
    version: SCHEMA_VERSION - 1,
    tables: [
      ...HARNESS_DB_TABLES,
      { name: "old_projection", columns: [{ name: "id", type: "TEXT", primaryKey: true }] },
    ],
    indexes: HARNESS_DB_INDEXES,
  };
  const retire = (object: string): SchemaTransition => ({
    fromVersion: SCHEMA_VERSION - 1,
    toVersion: SCHEMA_VERSION,
    migration: `migrate@v${SCHEMA_VERSION}`,
    object,
    disposition: "retire",
    dataPreservation: "projection rebuilt from ledger",
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-004: object gone from the catalog without a transition record is unapproved", () => {
    const result = inspectHarnessDbSchema(input(freshDb(), { manifests: [prev, current] }));
    expect(codes(result)).toContain("retirement_unapproved:old_projection");
    const wrong = inspectHarnessDbSchema(
      input(freshDb(), {
        manifests: [prev, current],
        transitions: [{ ...retire("old_projection"), disposition: "rebuild" }],
      }),
    );
    expect(codes(wrong)).toEqual(expect.arrayContaining(["retirement_unapproved:old_projection"]));
    expect(codes(wrong).some((c) => c.startsWith("disposition_mismatch"))).toBe(true);
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-005: a valid transition passes, only for its own object and version", () => {
    const ok = inspectHarnessDbSchema(
      input(freshDb(), { manifests: [prev, current], transitions: [retire("old_projection")] }),
    );
    expect(ok.findings).toEqual([]);
    const other = freshDb();
    other.exec("PRAGMA foreign_keys = OFF");
    const victim = HARNESS_DB_TABLES[HARNESS_DB_TABLES.length - 1]?.name as string;
    other.exec(`DROP TABLE ${victim}`);
    const result = inspectHarnessDbSchema(
      input(other, { manifests: [prev, current], transitions: [retire("old_projection")] }),
    );
    expect(codes(result)).toContain(`table_missing:${victim}`);
    const wrongVersion = inspectHarnessDbSchema(
      input(freshDb(), {
        manifests: [prev, current],
        transitions: [{ ...retire("old_projection"), fromVersion: 1, toVersion: 2 }],
      }),
    );
    expect(codes(wrongVersion)).toContain("retirement_unapproved:old_projection");
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-006: unknown/future version, corrupt manifest, ambiguous or empty transition fail-close; DB untouched", () => {
    const future = freshDb();
    future.setUserVersion(SCHEMA_VERSION + 5);
    expect(codes(inspectHarnessDbSchema(input(future)))).toEqual([
      `unknown_version:${SCHEMA_VERSION + 5}`,
    ]);
    const corrupt = inspectHarnessDbSchema(
      input(freshDb(), {
        manifests: [{ ...current, tables: [{ name: "bad name", columns: [] }] }],
      }),
    );
    expect(codes(corrupt)).toEqual(["manifest_corrupt:manifest"]);
    const ambiguous = inspectHarnessDbSchema(
      input(freshDb(), {
        manifests: [prev, current],
        transitions: [
          retire("old_projection"),
          { ...retire("old_projection"), disposition: "rebuild" },
        ],
      }),
    );
    expect(codes(ambiguous)).toContain(
      `transition_ambiguous:${SCHEMA_VERSION - 1}>${SCHEMA_VERSION}:old_projection`,
    );
    const historicalDb = freshDb();
    historicalDb.setUserVersion(30);
    const historicalAmbiguous = inspectHarnessDbSchema(
      input(historicalDb, {
        manifests: [
          { ...prev, version: 30 },
          { ...current, version: 31 },
        ],
        transitions: [
          { ...retire("old_projection"), fromVersion: 30, toVersion: 31, migration: "migrate@v31" },
          {
            ...retire("old_projection"),
            fromVersion: 30,
            toVersion: 31,
            migration: "migrate@v31",
            disposition: "rebuild",
          },
        ],
      }),
    );
    expect(codes(historicalAmbiguous)).toContain("transition_ambiguous:30>31:old_projection");
    const empty = inspectHarnessDbSchema(
      input(freshDb(), {
        manifests: [prev, current],
        transitions: [{ ...retire("old_projection"), dataPreservation: " " }],
      }),
    );
    expect(codes(empty)).toContain(
      `transition_invalid:${SCHEMA_VERSION - 1}>${SCHEMA_VERSION}:old_projection`,
    );
    const db = freshDb();
    const before = db.prepare("SELECT group_concat(sql) AS s FROM sqlite_master").get();
    inspectHarnessDbSchema(input(db));
    expect(db.prepare("SELECT group_concat(sql) AS s FROM sqlite_master").get()).toEqual(before);
    expect(db.userVersion()).toBe(SCHEMA_VERSION);
  });

  const tiny = (indexes: SchemaManifest["indexes"] = [], version = 1): SchemaManifest => ({
    version,
    tables: [
      {
        name: "t",
        columns: [
          { name: "id", type: "TEXT", primaryKey: true },
          { name: "x", type: "TEXT" },
        ],
      },
    ],
    indexes,
  });
  const tinyDb = (ddl: string) => {
    const db = openHarnessDb(":memory:");
    db.exec(ddl);
    db.setUserVersion(1);
    return db;
  };
  const tinyInput = (db: ReturnType<typeof tinyDb>, manifest = tiny()) => ({
    db,
    manifests: [manifest],
    transitions: [],
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-002b: constraints added beyond the manifest are drift", () => {
    const db = tinyDb(
      "CREATE TABLE t(id TEXT PRIMARY KEY, x TEXT NOT NULL UNIQUE CHECK(length(x)>0))",
    );
    const result = inspectHarnessDbSchema(tinyInput(db));
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        "constraint_drift:t:not-null",
        "constraint_drift:t:unique",
        "constraint_drift:t:check",
      ]),
    );
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-003b: PK-compatible unique index is allowed only in its exact form", () => {
    const ok = tinyDb(
      "CREATE TABLE t(id TEXT, x TEXT); CREATE UNIQUE INDEX idx_t_id_pk_compat ON t(id)",
    );
    expect(inspectHarnessDbSchema(tinyInput(ok)).findings).toEqual([]);
    for (const variant of [
      "CREATE UNIQUE INDEX idx_t_id_pk_compat ON t(id DESC)",
      "CREATE UNIQUE INDEX idx_t_id_pk_compat ON t(id COLLATE NOCASE)",
      "CREATE UNIQUE INDEX idx_t_id_pk_compat ON t(id) WHERE x IS NULL",
      "CREATE UNIQUE INDEX idx_t_other ON t(id)",
    ]) {
      const bad = tinyDb(`CREATE TABLE t(id TEXT, x TEXT); ${variant}`);
      expect(inspectHarnessDbSchema(tinyInput(bad)).ok).toBe(false);
    }
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-003c: a changed partial index predicate is shape drift", () => {
    const manifest = tiny([
      { name: "idx_t", table: "t", columns: ["x"], predicate: { kind: "is-null", column: "x" } },
    ]);
    const good = tinyDb(
      "CREATE TABLE t(id TEXT PRIMARY KEY, x TEXT); CREATE INDEX idx_t ON t(x) WHERE x IS NULL",
    );
    expect(inspectHarnessDbSchema(tinyInput(good, manifest)).findings).toEqual([]);
    const bad = tinyDb(
      "CREATE TABLE t(id TEXT PRIMARY KEY, x TEXT); CREATE INDEX idx_t ON t(x) WHERE x IS NOT NULL",
    );
    expect(codes(inspectHarnessDbSchema(tinyInput(bad, manifest)))).toContain(
      "index_shape_drift:idx_t",
    );
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-004b: an index retired without a transition record is unapproved", () => {
    const v1 = tiny([{ name: "idx_t", table: "t", columns: ["x"] }], 1);
    const v2 = tiny([], 2);
    const db = tinyDb("CREATE TABLE t(id TEXT PRIMARY KEY, x TEXT)");
    db.setUserVersion(2);
    const base = { db, manifests: [v1, v2] };
    expect(codes(inspectHarnessDbSchema({ ...base, transitions: [] }))).toContain(
      "retirement_unapproved:idx_t",
    );
    const retired = inspectHarnessDbSchema({
      ...base,
      transitions: [
        {
          fromVersion: 1,
          toVersion: 2,
          migration: "m",
          object: "idx_t",
          disposition: "retire",
          dataPreservation: "index only",
        },
      ],
    });
    expect(retired.findings).toEqual([]);
  });
});
