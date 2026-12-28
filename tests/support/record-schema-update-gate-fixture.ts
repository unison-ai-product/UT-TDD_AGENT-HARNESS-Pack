import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Finding, Inventory, SchemaRegistry } from "./record-schema-compat-fixture.ts";

/**
 * 型だけの stub (Red)。`dev/docs/design/harness/L6-function-design/record-schema-update-gate.md` §8 の
 * 公開関数を、未実装の `src/records/record-inventory.ts` から動的に読む。
 */
export type EntryKind = "file" | "directory" | "symlink" | "other";

/** 注入する fs。path は `/` 区切りの絶対 path (consumer root + 相対 path)。 */
export interface InventoryFs {
  /** entry の種類。無ければ null。symlink はたどらない。 */
  lstat(path: string): EntryKind | null;
  /** directory の直下の名前。 */
  readdir(path: string): string[];
  /** file の text。 */
  readFile(path: string): string;
}

export interface SnapshotFs {
  /** file の text。無ければ null。I/O の失敗は throw。 */
  readFile(path: string): string | null;
}

export interface RecordSchemaSnapshot {
  schema: "ut-tdd.record-schema-snapshot.v1";
  generation_id: string;
  registry: SchemaRegistry;
  record_roots: string[];
}

export type SnapshotRead =
  | { kind: "absent" }
  | { kind: "ok"; snapshot: RecordSchemaSnapshot }
  | { kind: "invalid"; findings: Finding[] };

export interface UpgradeDecision {
  allowStart: boolean;
  findings: Finding[];
}

export interface RecordInventoryApi {
  RECORD_ROOTS: readonly string[];
  collectRecordInventory(
    input: { consumerRoot: string; roots: readonly string[] },
    fs: InventoryFs,
  ): Inventory;
  readRecordSchemaSnapshot(
    input: { runtimeRoot: string; generationId: string },
    fs: SnapshotFs,
  ): SnapshotRead;
  checkRecordSchemaBeforeSwitch(
    input: {
      executingRegistry: SchemaRegistry;
      executingRoots: readonly string[];
      activeSnapshot: SnapshotRead;
      consumerRoot: string;
    },
    deps: { fs: InventoryFs; gate: { proceed: (decision: UpgradeDecision) => void } },
  ): UpgradeDecision;
  buildRollbackGateInput(input: {
    targetSnapshot: SnapshotRead;
    currentSnapshot: SnapshotRead;
    executingRoots: readonly string[];
    inventoryOf: (roots: readonly string[]) => Inventory;
    backups: unknown[];
  }):
    | { target: SchemaRegistry; installed: Inventory; backups: unknown[] }
    | { findings: Finding[] };
}

export function recordInventoryModulePath(): string {
  const executionRoot = process.env.UT_TDD_TEST_EXECUTION_ROOT;
  if (!executionRoot) throw new Error("The test execution snapshot is required");
  return join(executionRoot, "src", "records", "record-inventory.ts");
}

export async function requireRecordInventoryModule(): Promise<RecordInventoryApi> {
  const path = recordInventoryModulePath();
  if (!existsSync(path)) throw new Error("Record inventory module is absent");
  return (await import(pathToFileURL(path).href)) as RecordInventoryApi;
}

export const CONSUMER = "/consumer";
export const ROOT = ".ut-tdd/records/review-verdict";

/** 登録簿 N (版 B 相当)。被検関数から作らない独立のリテラル。 */
export function registryN(): SchemaRegistry {
  return {
    registry_revision: 1,
    families: [
      {
        schema_id: "review-verdict",
        readable_versions: [2, 3],
        writable_version: 3,
        migration_ref: "docs/migration/record-schema/review-verdict.md#2-to-3",
      },
    ],
  };
}

export function emptyRegistry(): SchemaRegistry {
  return { registry_revision: 1, families: [] };
}

export function envelope(revision: unknown, schemaId: unknown = "review-verdict"): string {
  return JSON.stringify({ schema_id: schemaId, schema_revision: revision });
}

type Node = { kind: "file"; text: string } | { kind: "directory" } | { kind: "symlink" };

/** メモリ上の tree。key は consumer root からの相対 path。親 directory は自動で作る。 */
export function memoryFs(entries: Record<string, Node>): InventoryFs & SnapshotFs {
  const nodes = new Map<string, Node>();
  const add = (rel: string, node: Node) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!nodes.has(dir)) nodes.set(dir, { kind: "directory" });
    }
    nodes.set(rel, node);
  };
  for (const [rel, node] of Object.entries(entries)) add(rel, node);
  const consumerRoot = resolve(CONSUMER);
  const rel = (path: string) => {
    const relativePath = relative(consumerRoot, resolve(path));
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath))
      throw new Error(`outside consumer: ${path}`);
    return relativePath.replaceAll("\\", "/");
  };
  return {
    lstat(path) {
      const node = nodes.get(rel(path));
      return node ? node.kind : null;
    },
    readdir(path) {
      const base = `${rel(path)}/`;
      return [...nodes.keys()]
        .filter((key) => key.startsWith(base) && !key.slice(base.length).includes("/"))
        .map((key) => key.slice(base.length));
    },
    readFile(path) {
      const node = nodes.get(rel(path));
      if (!node) return null as unknown as string;
      if (node.kind !== "file") throw new Error(`not a file: ${path}`);
      return node.text;
    },
  };
}

export const file = (text: string): Node => ({ kind: "file", text });
export const dir = (): Node => ({ kind: "directory" });
export const symlink = (): Node => ({ kind: "symlink" });

export function snapshotText(
  value: Partial<RecordSchemaSnapshot> & Record<string, unknown>,
): string {
  return JSON.stringify({
    schema: "ut-tdd.record-schema-snapshot.v1",
    generation_id: "gen-b",
    registry: registryN(),
    record_roots: [ROOT],
    ...value,
  });
}
