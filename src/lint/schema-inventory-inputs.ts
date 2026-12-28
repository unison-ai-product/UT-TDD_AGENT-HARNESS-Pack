/**
 * schema-inventory の doctor 配線 I/O adapter (issue #1128, AC-036 b)。
 * 契約: dev/docs/design/harness/L6-function-design/harness-db-schema-inventory.md §2。
 * DB は read-only で開く。読めない対象は pass にせず fail-close する。
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { HARNESS_DB_INDEXES, HARNESS_DB_TABLES, SCHEMA_VERSION } from "../schema/harness-db.ts";
import {
  inspectHarnessDbSchema,
  type SchemaManifest,
  type SchemaTransition,
} from "./schema-inventory.ts";

const TRANSITIONS_PATH = "dev/docs/governance/harness-db-schema-transitions.json";
const MANIFESTS_PATH = "dev/docs/governance/harness-db-schema-manifests.json";

interface ReadOnlyDb {
  prepare(sql: string): {
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
  };
  close(): void;
}

function openReadOnly(path: string): ReadOnlyDb {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (p: string, o: { readOnly: boolean }) => ReadOnlyDb;
  };
  return new DatabaseSync(path, { readOnly: true });
}

function loadJsonArray<T>(repoRoot: string, relative: string): T[] {
  const file = join(repoRoot, relative);
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed)) throw new Error(`${relative} must be an array`);
  return parsed as T[];
}

export function checkSchemaInventory(repoRoot: string): { messages: string[]; ok: boolean } {
  const fail = (reason: string) => ({
    messages: [`schema-inventory - violation: ${reason}`],
    ok: false,
  });
  if (!existsSync(repoRoot)) return fail("repo root could not be read");
  const dbPath = join(repoRoot, ".ut-tdd", "harness.db");
  if (!existsSync(dbPath)) return { messages: ["schema-inventory - OK (DB 無し)"], ok: true };
  let db: ReadOnlyDb | undefined;
  try {
    const transitions = loadJsonArray<SchemaTransition>(repoRoot, TRANSITIONS_PATH);
    const past = loadJsonArray<SchemaManifest>(repoRoot, MANIFESTS_PATH);
    db = openReadOnly(dbPath);
    const userVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? -1);
    if (userVersion > SCHEMA_VERSION) {
      return fail(`unknown_version: user_version ${userVersion} is newer than v${SCHEMA_VERSION}`);
    }
    if (past.some((m) => !(m.version < SCHEMA_VERSION))) {
      return fail("history manifests must be older than the current version (no same/future)");
    }
    if (new Set(past.map((m) => m.version)).size !== past.length) {
      return fail("history manifests contain duplicate versions");
    }
    const current: SchemaManifest = {
      version: SCHEMA_VERSION,
      tables: HARNESS_DB_TABLES,
      indexes: HARNESS_DB_INDEXES,
    };
    const result = inspectHarnessDbSchema({ db, manifests: [...past, current], transitions });
    if (result.ok) return { messages: ["schema-inventory - OK"], ok: true };
    const sample = result.findings
      .slice(0, 5)
      .map((f) => `${f.code}:${f.object}`)
      .join(", ");
    return fail(`${result.findings.length} (${sample})`);
  } catch {
    return fail("harness.db schema or transition inventory could not be read");
  } finally {
    db?.close();
  }
}
