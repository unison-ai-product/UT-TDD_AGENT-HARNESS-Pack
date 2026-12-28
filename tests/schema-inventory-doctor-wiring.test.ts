import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildFullDoctorCheckDefinitions } from "../src/doctor/check-definitions.ts";
import { FULL_DOCTOR_OUTPUT_IDS } from "../src/doctor/profiles.ts";
import { DEFERRED_LINTS } from "../src/lint/lint-wiring.ts";
import { checkSchemaInventory } from "../src/lint/schema-inventory-inputs.ts";
import {
  createTableSql,
  HARNESS_DB_INDEXES,
  HARNESS_DB_TABLES,
  SCHEMA_VERSION,
} from "../src/schema/harness-db.ts";
import { openHarnessDb } from "../src/state-db/index.ts";
import { migrate } from "../src/state-db/migration.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) removeTestTree(r);
});

function repoWithDb(mutate?: (db: ReturnType<typeof openHarnessDb>) => void) {
  const root = mkdtempSync(join(tmpdir(), "schema-inv-wiring-"));
  roots.push(root);
  mkdirSync(join(root, ".ut-tdd"), { recursive: true });
  const db = openHarnessDb(join(root, ".ut-tdd", "harness.db"), { repoRoot: root });
  migrate(db);
  mutate?.(db);
  db.close();
  return root;
}

const TRANSITIONS = "dev/docs/governance/harness-db-schema-transitions.json";
const MANIFESTS = "dev/docs/governance/harness-db-schema-manifests.json";

function writeRaw(root: string, name: string, body: string) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}
const writeJson = (root: string, name: string, value: unknown) =>
  writeRaw(root, name, JSON.stringify(value));

const prevManifest = {
  version: SCHEMA_VERSION - 1,
  tables: [
    ...HARNESS_DB_TABLES,
    { name: "old_projection", columns: [{ name: "id", type: "TEXT", primaryKey: true }] },
  ],
  indexes: HARNESS_DB_INDEXES,
};
const retire = (object: string) => ({
  fromVersion: SCHEMA_VERSION - 1,
  toVersion: SCHEMA_VERSION,
  migration: `migrate@v${SCHEMA_VERSION}`,
  object,
  disposition: "retire",
  dataPreservation: "projection rebuilt from ledger",
});

const dropOne = (db: ReturnType<typeof openHarnessDb>) => {
  db.exec("PRAGMA foreign_keys = OFF");
  const victim = HARNESS_DB_TABLES[HARNESS_DB_TABLES.length - 1]?.name as string;
  db.exec(`DROP TABLE ${victim}`);
};

describe("schema-inventory doctor wiring (AC-036 b / #1128)", () => {
  it("CANDIDATE-U-SCHEMA-INVENTORY-007: migration-less schema drop fails; only a matching transition passes", () => {
    expect(checkSchemaInventory(repoWithDb()).ok).toBe(true);
    // (i) DB から現行 manifest の table が消えている
    const dropped = checkSchemaInventory(repoWithDb(dropOne));
    expect(dropped.ok).toBe(false);
    expect(dropped.messages.join("\n")).toContain("table_missing");
    // (ii) 前 version の manifest にあった object が現行から消え、transition が無い
    const root = repoWithDb();
    writeJson(root, MANIFESTS, [prevManifest]);
    const bad = checkSchemaInventory(root);
    expect(bad.ok).toBe(false);
    expect(bad.messages.join("\n")).toContain("retirement_unapproved");
    writeJson(root, TRANSITIONS, [retire("old_projection")]);
    expect(checkSchemaInventory(root).ok).toBe(true);
    // (iii) 無関係な object の transition では通らない
    writeJson(root, TRANSITIONS, [retire("some_other_table")]);
    expect(checkSchemaInventory(root).ok).toBe(false);
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-008: no DB passes; newer version and corrupt transitions fail", () => {
    const empty = mkdtempSync(join(tmpdir(), "schema-inv-wiring-"));
    roots.push(empty);
    expect(checkSchemaInventory(empty).ok).toBe(true);
    const newer = repoWithDb((db) => db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`));
    expect(checkSchemaInventory(newer).ok).toBe(false);
    const corrupt = repoWithDb();
    writeRaw(corrupt, TRANSITIONS, "{not json");
    expect(checkSchemaInventory(corrupt).ok).toBe(false);
  });

  const asVersion = (v: number) => (db: ReturnType<typeof openHarnessDb>) =>
    db.exec(`PRAGMA user_version = ${v}`);
  const currentShape = (version: number) => ({
    version,
    tables: HARNESS_DB_TABLES,
    indexes: HARNESS_DB_INDEXES,
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-008: older DB is checked against its own manifest, never passed unchecked", () => {
    const prev = SCHEMA_VERSION - 1;
    const noManifest = repoWithDb(asVersion(prev));
    expect(checkSchemaInventory(noManifest).ok).toBe(false);
    expect(checkSchemaInventory(noManifest).messages.join("\n")).toContain("unknown_version");
    const intact = repoWithDb(asVersion(prev));
    writeJson(intact, MANIFESTS, [currentShape(prev)]);
    expect(checkSchemaInventory(intact).ok).toBe(true);
    const dropped = repoWithDb((db) => {
      dropOne(db);
      asVersion(prev)(db);
    });
    writeJson(dropped, MANIFESTS, [currentShape(prev)]);
    const r = checkSchemaInventory(dropped);
    expect(r.ok).toBe(false);
    expect(r.messages.join("\n")).toContain("table_missing");
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-008: dropping a current-manifest table is table_missing, not retirement_unapproved", () => {
    const r = checkSchemaInventory(
      repoWithDb((db) => {
        db.exec("PRAGMA foreign_keys = OFF");
        db.exec("DROP TABLE artifact_registry");
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.messages.join("\n")).toContain("table_missing");
    expect(r.messages.join("\n")).not.toContain("retirement_unapproved");
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-008: a same-version history manifest cannot shadow the canonical definitions", () => {
    const root = repoWithDb((db) => {
      db.exec("PRAGMA foreign_keys = OFF");
      for (const t of HARNESS_DB_TABLES) db.exec(`DROP TABLE IF EXISTS ${t.name}`);
    });
    writeJson(root, MANIFESTS, [{ version: SCHEMA_VERSION, tables: [], indexes: [] }]);
    expect(checkSchemaInventory(root).ok).toBe(false);
    const dup = repoWithDb();
    writeJson(dup, MANIFESTS, [currentShape(SCHEMA_VERSION - 1), currentShape(SCHEMA_VERSION - 1)]);
    expect(checkSchemaInventory(dup).ok).toBe(false);
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-008: a future user_version fails even when a future manifest exists in history", () => {
    const future = SCHEMA_VERSION + 1;
    const root = repoWithDb(asVersion(future));
    writeJson(root, MANIFESTS, [currentShape(future)]);
    expect(checkSchemaInventory(root).ok).toBe(false);
  });

  // v31 has two shapes: the canonical schema has no plan_alias (ee6cbd7a3, src/schema/harness-db.ts
  // and src/schema/harness-db-catalog.ts); migration also accepts v30/v31 DBs carrying the old CHECK.
  // This test checks both the canonical tracked shape and the isolated old-CHECK migration shape.
  it("#1128 regression: tracked v31 schema and migration rebuild targets match", () => {
    const trackedManifests = readFileSync(join(process.cwd(), MANIFESTS), "utf8");
    const trackedTransitions = readFileSync(join(process.cwd(), TRANSITIONS), "utf8");
    const manifests = JSON.parse(trackedManifests) as Array<{
      version: number;
      tables: typeof HARNESS_DB_TABLES;
      indexes: typeof HARNESS_DB_INDEXES;
    }>;
    const v31 = manifests.find((entry) => entry.version === 31);
    expect(v31).toBeDefined();
    expect(v31?.tables).toEqual(HARNESS_DB_TABLES);
    expect(v31?.indexes).toEqual(HARNESS_DB_INDEXES);
    for (const name of ["vmodel_source_target_edges", "vmodel_item_target_edges"]) {
      const table = v31?.tables.find((entry) => entry.name === name);
      expect(table).toBeDefined();
      expect(JSON.stringify(table?.checks)).not.toContain("plan_alias");
    }

    const manifestRoot = repoWithDb((db) => db.setUserVersion(31));
    writeRaw(manifestRoot, MANIFESTS, trackedManifests);
    writeRaw(manifestRoot, TRANSITIONS, trackedTransitions);
    expect(checkSchemaInventory(manifestRoot).ok).toBe(true);

    const root = repoWithDb();
    const db = openHarnessDb(join(root, ".ut-tdd", "harness.db"), { repoRoot: root });
    const targets = ["vmodel_source_target_edges", "vmodel_item_target_edges"];
    try {
      for (const name of targets) {
        const definition = HARNESS_DB_TABLES.find((table) => table.name === name);
        if (!definition) throw new Error(`missing fixture definition: ${name}`);
        db.exec(`DROP TABLE ${name}`);
        db.exec(
          createTableSql(definition).replace(
            "IN ('artifact_family', 'artifact_path', 'target_slot')",
            "IN ('plan_alias', 'artifact_family', 'artifact_path', 'target_slot')",
          ),
        );
      }
      db.setUserVersion(31);
      const beforeSql = new Map(
        targets.map((name) => [
          name,
          String(
            db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)
              ?.sql ?? "",
          ),
        ]),
      );
      migrate(db);
      const rebuilt = targets
        .filter(
          (name) =>
            beforeSql.get(name)?.includes("'plan_alias'") &&
            !String(
              db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)
                ?.sql ?? "",
            ).includes("'plan_alias'"),
        )
        .sort();
      expect(rebuilt).toEqual([...targets].sort());
      for (const name of targets) {
        const actualSql = String(
          db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)
            ?.sql ?? "",
        );
        const definition = HARNESS_DB_TABLES.find((table) => table.name === name);
        if (!definition || actualSql.length === 0)
          throw new Error(`missing migrated table: ${name}`);
        const normalize = (sql: string) =>
          sql
            .replace(/IF NOT EXISTS/i, "")
            .replaceAll('"', "")
            .replaceAll("`", "")
            .replace(/\s+/g, " ")
            .trim();
        expect(normalize(actualSql)).toBe(normalize(createTableSql(definition)));
      }
      const transitions = JSON.parse(trackedTransitions) as Array<{
        fromVersion: number;
        toVersion: number;
        disposition: string;
        object: string;
      }>;
      const declared = transitions
        .filter(
          (entry) =>
            entry.fromVersion === 31 && entry.toVersion === 32 && entry.disposition === "rebuild",
        )
        .map((entry) => entry.object)
        .sort();
      expect(rebuilt).toEqual(declared);
    } finally {
      db.close();
    }
  });

  it("CANDIDATE-U-SCHEMA-INVENTORY-009: wired into doctor, no longer deferred, DB untouched", () => {
    expect(FULL_DOCTOR_OUTPUT_IDS).toContain("schema-inventory");
    const defs = buildFullDoctorCheckDefinitions({ repoRoot: "." } as never);
    expect(defs.map((d) => d.id)).toContain("schema-inventory");
    expect(Object.hasOwn(DEFERRED_LINTS, "schema-inventory")).toBe(false);
    const root = repoWithDb();
    const before = checkSchemaInventory(root);
    const after = checkSchemaInventory(root);
    expect(after).toEqual(before);
  });
});
