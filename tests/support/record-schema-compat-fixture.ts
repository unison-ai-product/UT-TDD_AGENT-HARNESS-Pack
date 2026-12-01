import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export interface SchemaFamily {
  schema_id: string;
  readable_versions: number[];
  writable_version: number;
  migration_ref: string | null;
}

export interface SchemaRegistry {
  registry_revision: 1;
  families: SchemaFamily[];
}

export interface Finding {
  rule: string;
  subject: string;
  reason?: string;
  schema_id?: string;
  found?: number;
  readable?: number[];
  requested?: unknown;
  writable?: number;
}

export interface Inventory {
  records: { path: string; schema_id: string; schema_revision: number | null }[];
  allRecordPaths: string[];
}

export interface Backup {
  record_path: string;
  schema_id: string;
  schema_revision: number;
  backup_path: string;
  intact: boolean;
}

interface UpgradeDecision {
  allowStart: boolean;
  findings: Finding[];
}

interface RollbackDecision {
  allow: boolean;
  readable: string[];
  restorable: string[];
  blocked: { path: string; schema_id: string; found: number | null; reason: string }[];
  unrollbackable: { schema_id: string; revisions: (number | null)[] }[];
  findings: Finding[];
}

interface RecordSchemaApi {
  validateSchemaRegistry(registry: unknown): Finding[];
  readRecord(input: {
    registry: unknown;
    expectedSchemaId: string;
    raw: unknown;
    subject: string;
  }):
    | { ok: true; revision: number; record: Record<string, unknown> }
    | { ok: false; finding: Finding };
  writeRecord(
    input: {
      registry: unknown;
      schemaId: string;
      subject: string;
      requestedRevision?: unknown;
      body: Record<string, unknown>;
    },
    io: { writeFile: (path: string, text: string) => void },
  ): { ok: true; revision: number; text: string } | { ok: false; finding: Finding };
  checkWritableBump(
    prev: unknown,
    next: unknown,
    deps: { exists: (path: string) => boolean },
  ): Finding[];
  startUpgrade(
    input: { next: SchemaRegistry; installed: Inventory },
    gate: { proceed: (decision: UpgradeDecision) => void },
  ): UpgradeDecision;
  startRollback(
    input: { target: SchemaRegistry; installed: Inventory; backups: Backup[] },
    gate: { proceed: (decision: RollbackDecision) => void },
  ): RollbackDecision;
}

export function makeRegistry(): SchemaRegistry {
  return {
    registry_revision: 1,
    families: [
      {
        schema_id: "review-verdict",
        readable_versions: [1, 2],
        writable_version: 2,
        migration_ref: "docs/migration/record-schema/review-verdict.md#1-to-2",
      },
      {
        schema_id: "receipt",
        readable_versions: [1],
        writable_version: 1,
        migration_ref: null,
      },
    ],
  };
}

export function makeRecord(revision: number) {
  return {
    schema_id: "review-verdict",
    schema_revision: revision,
    verdict: "PASS",
    extra: { z: 1 },
  };
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function recordSchemaModulePath(): string {
  const executionRoot = process.env.UT_TDD_TEST_EXECUTION_ROOT;
  if (!executionRoot) throw new Error("The test execution snapshot is required");
  return join(executionRoot, "src", "records", "schema-compat.ts");
}

export async function loadRecordSchemaModule(): Promise<RecordSchemaApi | null> {
  const path = recordSchemaModulePath();
  if (!existsSync(path)) return null;
  return (await import(pathToFileURL(path).href)) as RecordSchemaApi;
}

export async function requireRecordSchemaModule(): Promise<RecordSchemaApi> {
  const module = await loadRecordSchemaModule();
  if (module === null) throw new Error("Record schema compatibility module is absent");
  return module;
}

export function readRecordSchemaSource(): string {
  return readFileSync(recordSchemaModulePath(), "utf8");
}
