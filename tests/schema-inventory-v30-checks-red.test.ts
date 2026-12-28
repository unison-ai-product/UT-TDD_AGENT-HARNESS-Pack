import { describe, expect } from "vitest";
import { inspectHarnessDbSchema } from "../src/lint/schema-inventory.ts";
import {
  createIndexSql,
  HARNESS_DB_INDEXES,
  HARNESS_DB_TABLES,
  SCHEMA_VERSION,
} from "../src/schema/harness-db.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { migrate } from "../src/state-db/migration.ts";
import { greenOracle } from "./support/red-pair.ts";

const activeTargetTables = ["vmodel_source_target_edges", "vmodel_item_target_edges"] as const;

function inventory(db: ReturnType<typeof openHarnessDb>) {
  return inspectHarnessDbSchema({
    db,
    manifests: [
      { version: SCHEMA_VERSION, tables: HARNESS_DB_TABLES, indexes: HARNESS_DB_INDEXES },
    ],
    transitions: [],
  });
}

// Compare an older-version DB against the current catalog (the manifest version is the DB's own).
function legacyCheckInventory(db: ReturnType<typeof openHarnessDb>) {
  return inspectHarnessDbSchema({
    db,
    manifests: [
      { version: db.userVersion(), tables: HARNESS_DB_TABLES, indexes: HARNESS_DB_INDEXES },
    ],
    transitions: [],
  });
}

/**
 * Reproduce the v30-only CHECK delta present at 0321f31c: PLAN_ALIAS was still an allowed
 * target kind in both live vmodel edge tables. The rest of the DB comes from current DDL so
 * this narrowly isolates the historical CHECK shape without copying unrelated schema.
 */
function seedTargetRows(db: ReturnType<typeof openHarnessDb>, includeLegacyAlias = false) {
  db.prepare(
    `INSERT INTO vmodel_sources
      (source_id, ordinal, source_title, disposition, target_ref, reason, row_digest, manifest_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "SOURCE-2694",
    1,
    "migration source",
    "reference",
    "docs/retained.md",
    "fixture",
    "source-row",
    "manifest",
  );
  db.prepare(
    "INSERT INTO vmodel_categories (category_id, category_name, row_digest) VALUES (?, ?, ?)",
  ).run("CATEGORY-2694", "migration category", "category-row");
  db.prepare(
    `INSERT INTO vmodel_semantic_items
      (item_id, item_name, category_id, source_status, source_ref, source_file, row_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "ITEM-2694",
    "migration item",
    "CATEGORY-2694",
    "adopted",
    "SOURCE-2694",
    "docs/retained.md",
    "item-row",
  );
  db.prepare(
    `INSERT INTO vmodel_source_target_edges
      (edge_id, source_id, disposition, target_type, target_ref, row_digest)
      VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    "SOURCE-EDGE-2694",
    "SOURCE-2694",
    "reference",
    "artifact_path",
    "docs/retained.md",
    "source-edge-row",
  );
  db.prepare(
    `INSERT INTO vmodel_item_target_edges
      (edge_id, item_id, target_status, target_kind, target_ref, issue, reason, source_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "ITEM-EDGE-2694",
    "ITEM-2694",
    "reference",
    includeLegacyAlias ? "plan_alias" : "artifact_path",
    "docs/retained.md",
    null,
    "fixture",
    "item-edge-row",
  );
}

function activeRows(db: ReturnType<typeof openHarnessDb>) {
  return {
    source: db.prepare("SELECT * FROM vmodel_source_target_edges ORDER BY edge_id").all(),
    item: db.prepare("SELECT * FROM vmodel_item_target_edges ORDER BY edge_id").all(),
  };
}

function expectSeedRows(db: ReturnType<typeof openHarnessDb>, includeLegacyAlias = false) {
  const rows = activeRows(db);
  expect(rows.source).toHaveLength(1);
  expect(rows.source[0]?.edge_id).toBe("SOURCE-EDGE-2694");
  expect(rows.item).toHaveLength(1);
  expect(rows.item[0]?.edge_id).toBe("ITEM-EDGE-2694");
  expect(rows.item[0]?.target_kind).toBe(includeLegacyAlias ? "plan_alias" : "artifact_path");
}

function expectLegacyPlanAliasCheckDrift(db: ReturnType<typeof openHarnessDb>) {
  const findings = legacyCheckInventory(db).findings;
  expect(findings).toHaveLength(4);
  expect(findings.every((finding) => finding.code === "constraint_drift")).toBe(true);
  expect([...new Set(findings.map((finding) => finding.object))].sort()).toEqual(
    [...activeTargetTables].sort().map((table) => `${table}:check`),
  );
}

function createV30WithPlanAliasChecks(version = 30, includeLegacyAlias = false) {
  const db = openHarnessDb(":memory:");
  migrate(db);
  db.exec("PRAGMA foreign_keys = OFF");
  for (const table of activeTargetTables) {
    const sql = String(
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
        ?.sql ?? "",
    );
    if (!sql) throw new Error(`missing fixture table: ${table}`);
    const column = table === "vmodel_source_target_edges" ? "target_type" : "target_kind";
    const legacySql = sql.replace(
      new RegExp(`(${column} IN \\()('artifact_family')`),
      "$1'plan_alias', $2",
    );
    if (legacySql === sql) throw new Error(`v30 CHECK fixture did not change: ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(legacySql);
    for (const index of HARNESS_DB_INDEXES.filter((candidate) => candidate.table === table))
      db.exec(createIndexSql(index));
    const actual = String(
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
        ?.sql ?? "",
    );
    if (!actual.includes("'plan_alias'"))
      throw new Error(`v30 CHECK precondition missing: ${table}`);
  }
  db.exec("PRAGMA foreign_keys = ON");
  seedTargetRows(db, includeLegacyAlias);
  db.setUserVersion(version);
  return db;
}

describe("CANDIDATE-IT-SCHEMA-INVENTORY-003 v30 CHECK compatibility (#2694)", () => {
  for (const fromVersion of [30, 31]) {
    greenOracle(
      `migrate repairs both historical PLAN_ALIAS CHECKs from v${fromVersion} and preserves compatible rows`,
      () => {
        const db = createV30WithPlanAliasChecks(fromVersion);
        try {
          expectSeedRows(db);
          expectLegacyPlanAliasCheckDrift(db);
          const oldSql = activeTargetTables.map((table) =>
            db
              .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
              .get(table),
          );
          expect(oldSql).toHaveLength(2);
          expect(oldSql.every((row) => String(row?.sql ?? "").includes("'plan_alias'"))).toBe(true);
          const beforeRows = activeRows(db);
          const result = migrate(db);
          expect(result).toMatchObject({
            fromVersion,
            toVersion: SCHEMA_VERSION,
            applied: true,
          });
          const presentTables = db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?) ORDER BY name",
            )
            .all(...activeTargetTables);
          expect(presentTables).toEqual([
            { name: "vmodel_item_target_edges" },
            { name: "vmodel_source_target_edges" },
          ]);
          expect(inventory(db).findings).toEqual([]);
          expect(activeRows(db)).toEqual(beforeRows);
          const beforeRemigrate = activeRows(db);
          const second = migrate(db);
          expect(second).toMatchObject({ fromVersion: SCHEMA_VERSION, applied: false });
          expect(activeRows(db)).toEqual(beforeRemigrate);
        } finally {
          db.close();
        }
      },
    );
  }

  greenOracle(
    "a non-convertible PLAN_ALIAS row rolls back both table rebuilds and user_version",
    () => {
      const db = createV30WithPlanAliasChecks(30, true);
      try {
        expectSeedRows(db, true);
        const beforeRows = activeRows(db);
        const beforeSql = activeTargetTables.map((table) =>
          db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
        );
        expect(() => migrate(db)).toThrow(/cannot preserve retired plan_alias rows/);
        expect(db.userVersion()).toBe(30);
        expect(activeRows(db)).toEqual(beforeRows);
        expect(
          activeTargetTables.map((table) =>
            db
              .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
              .get(table),
          ),
        ).toEqual(beforeSql);
        expect(
          db
            .prepare("SELECT name FROM sqlite_master WHERE name LIKE '__v32_%' ORDER BY name")
            .all(),
        ).toEqual([]);
      } finally {
        db.close();
      }
    },
  );

  for (const dependent of ["index", "trigger", "foreign-key"] as const) {
    greenOracle(
      `unknown ${dependent} dependency on an active target table is preserved and blocks rebuild`,
      () => {
        const db = createV30WithPlanAliasChecks();
        try {
          expectSeedRows(db);
          if (dependent === "index") {
            db.exec("CREATE INDEX extra_target_idx ON vmodel_item_target_edges(target_kind)");
          } else if (dependent === "trigger") {
            db.exec(
              "CREATE TRIGGER audit_target AFTER INSERT ON vmodel_item_target_edges BEGIN SELECT 1; END",
            );
          } else {
            db.exec(
              "CREATE TABLE hold_target_edge(child TEXT REFERENCES vmodel_source_target_edges(edge_id) ON DELETE CASCADE)",
            );
            db.prepare("INSERT INTO hold_target_edge(child) VALUES (?)").run("SOURCE-EDGE-2694");
          }
          const beforeRows = activeRows(db);
          const beforeSql = activeTargetTables.map((table) =>
            db
              .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
              .get(table),
          );
          expect(() => migrate(db)).toThrow(/unsupported dependent|inbound foreign key/);
          expect(db.userVersion()).toBe(30);
          expect(activeRows(db)).toEqual(beforeRows);
          expect(
            activeTargetTables.map((table) =>
              db
                .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
                .get(table),
            ),
          ).toEqual(beforeSql);
          if (dependent === "index")
            expect(
              db.prepare("SELECT name FROM sqlite_master WHERE name = 'extra_target_idx'").get(),
            ).toEqual({ name: "extra_target_idx" });
          else if (dependent === "trigger")
            expect(
              db.prepare("SELECT name FROM sqlite_master WHERE name = 'audit_target'").get(),
            ).toEqual({ name: "audit_target" });
          else
            expect(db.prepare("SELECT child FROM hold_target_edge").all()).toEqual([
              { child: "SOURCE-EDGE-2694" },
            ]);
        } finally {
          db.close();
        }
      },
    );
  }

  greenOracle(
    "an inbound foreign key with SQLite case-insensitive table spelling blocks rebuild",
    () => {
      const db = createV30WithPlanAliasChecks();
      try {
        expectSeedRows(db);
        db.exec(
          "CREATE TABLE hold_upper_target_edge(child TEXT REFERENCES VMODEL_SOURCE_TARGET_EDGES(edge_id) ON DELETE CASCADE)",
        );
        db.prepare("INSERT INTO hold_upper_target_edge(child) VALUES (?)").run("SOURCE-EDGE-2694");
        const beforeRows = activeRows(db);
        const beforeHold = db.prepare("SELECT child FROM hold_upper_target_edge").all();
        expect(() => migrate(db)).toThrow(/inbound foreign key from hold_upper_target_edge/);
        expect(db.userVersion()).toBe(30);
        expect(activeRows(db)).toEqual(beforeRows);
        expect(db.prepare("SELECT child FROM hold_upper_target_edge").all()).toEqual(beforeHold);
      } finally {
        db.close();
      }
    },
  );

  greenOracle("a mismatched registered index is not recreated over its prior shape", () => {
    const db = createV30WithPlanAliasChecks();
    try {
      db.exec("DROP INDEX idx_vmodel_item_target_status");
      db.exec("CREATE INDEX idx_vmodel_item_target_status ON vmodel_item_target_edges(target_ref)");
      const beforeSql = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("idx_vmodel_item_target_status");
      expect(() => migrate(db)).toThrow(/unsupported dependent index/);
      expect(db.userVersion()).toBe(30);
      expect(
        db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get("idx_vmodel_item_target_status"),
      ).toEqual(beforeSql);
    } finally {
      db.close();
    }
  });

  greenOracle(
    "an unrelated unknown object survives migration and remains an inventory finding",
    () => {
      const db = createV30WithPlanAliasChecks();
      try {
        db.exec("CREATE TABLE rogue_migration_table (id TEXT PRIMARY KEY)");
        db.exec("CREATE INDEX rogue_migration_index ON findings(status)");
        migrate(db);
        expect(
          inventory(db).findings.map((finding) => `${finding.code}:${finding.object}`),
        ).toEqual(
          expect.arrayContaining([
            "table_unexpected:rogue_migration_table",
            "index_unexpected:rogue_migration_index",
          ]),
        );
      } finally {
        db.close();
      }
    },
  );

  greenOracle("a late migration failure rolls back the earlier active table rebuild", () => {
    const db = createV30WithPlanAliasChecks();
    try {
      db.exec("CREATE TABLE __v32_vmodel_item_target_edges (id TEXT)");
      const beforeRows = activeRows(db);
      const beforeSourceSql = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("vmodel_source_target_edges");
      expect(() => migrate(db)).toThrow(/temporary migration table already exists/);
      expect(db.userVersion()).toBe(30);
      expect(activeRows(db)).toEqual(beforeRows);
      expect(
        db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get("vmodel_source_target_edges"),
      ).toEqual(beforeSourceSql);
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE name = '__v32_vmodel_item_target_edges'")
          .get(),
      ).toEqual({ name: "__v32_vmodel_item_target_edges" });
    } finally {
      db.close();
    }
  });

  greenOracle("a case-insensitive temporary-table collision preserves all prior data", () => {
    const db = createV30WithPlanAliasChecks();
    try {
      db.exec('CREATE TABLE "__V32_VMODEL_SOURCE_TARGET_EDGES" (marker TEXT)');
      db.exec("INSERT INTO \"__V32_VMODEL_SOURCE_TARGET_EDGES\" (marker) VALUES ('kept')");
      const beforeRows = activeRows(db);
      const beforeTempRows = db
        .prepare('SELECT marker FROM "__V32_VMODEL_SOURCE_TARGET_EDGES"')
        .all();
      expect(() => migrate(db)).toThrow(/already exists/i);
      expect(db.userVersion()).toBe(30);
      expect(activeRows(db)).toEqual(beforeRows);
      expect(db.prepare('SELECT marker FROM "__V32_VMODEL_SOURCE_TARGET_EDGES"').all()).toEqual(
        beforeTempRows,
      );
    } finally {
      db.close();
    }
  });
});
