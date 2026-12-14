import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type DirectoryFsyncDeps,
  fsyncDirectory as fsyncRuntimeDirectory,
  fsyncRenamedFile as fsyncRuntimeRenamedFile,
} from "../shared/fs.ts";
import { ConsumerRecordSchemaIncompatibilityError } from "./record-schema-install-error.ts";
import {
  type Backup,
  type Finding,
  type Inventory,
  type SchemaRegistry,
  startRollback,
  startUpgrade,
  type UpgradeDecision,
  validateSchemaRegistry,
} from "./schema-compat.ts";

export const RECORD_ROOTS: readonly string[] = [];
export const RECORD_SCHEMA_REGISTRY: SchemaRegistry = { registry_revision: 1, families: [] };

export interface RecordSchemaConfig {
  readonly registry: SchemaRegistry;
  readonly roots: readonly string[];
}

export interface RecordSchemaInstallHooks {
  readonly checkRecordSchema: () => void;
  readonly publishRecordSchemaSnapshot: (bundle: {
    readonly identity: { readonly generation_id: string };
  }) => void;
  readonly cleanupPublishedRecordSchemaSnapshot: () => void;
}

export type RecordEntryKind = "file" | "directory" | "symlink" | "other";

export interface InventoryFs {
  lstat(path: string): RecordEntryKind | null;
  readdir(path: string): string[];
  readFile(path: string): string;
}

export interface SnapshotFs {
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

export interface SnapshotPublishFs extends SnapshotFs {
  readonly platform: NodeJS.Platform;
  mkdir(path: string): void;
  open(path: string, flags: string | number): number;
  write(fd: number, text: string): void;
  fsync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
  removeDirectory(path: string): void;
  exists(path: string): boolean;
  readdir(path: string): string[];
}

export function nodeSnapshotPublishFs(
  platform: NodeJS.Platform = process.platform,
): SnapshotPublishFs {
  return {
    platform,
    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    mkdir: (path) => mkdirSync(path),
    open: (path, flags) => openSync(path, flags),
    write: (fd, text) => writeFileSync(fd, text),
    fsync: (fd) => fsyncSync(fd),
    close: (fd) => closeSync(fd),
    rename: (from, to) => renameSync(from, to),
    remove: (path) => rmSync(path),
    removeDirectory: (path) => rmdirSync(path),
    exists: existsSync,
    readdir: (path) => readdirSync(path),
  };
}

const compareCodePoints = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function snapshotPath(runtimeRoot: string, generationId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(generationId))
    throw new Error("invalid-generation-id");
  return join(runtimeRoot, "record-schema", `${generationId}.json`);
}

function isValidRecordRoot(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !isAbsolute(value) &&
    !value.includes("\\") &&
    !/^[A-Za-z]:/.test(value) &&
    value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
  );
}

function validateSnapshot(value: unknown, generationId: string): RecordSchemaSnapshot | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const snapshot = value as Partial<RecordSchemaSnapshot>;
  if (
    snapshot.schema !== "ut-tdd.record-schema-snapshot.v1" ||
    snapshot.generation_id !== generationId ||
    !Array.isArray(snapshot.record_roots) ||
    snapshot.record_roots.some((root) => !isValidRecordRoot(root)) ||
    new Set(snapshot.record_roots).size !== snapshot.record_roots.length ||
    [...snapshot.record_roots]
      .sort(compareCodePoints)
      .some((root, index) => root !== snapshot.record_roots?.[index]) ||
    validateSchemaRegistry(snapshot.registry).length > 0
  )
    return null;
  return snapshot as RecordSchemaSnapshot;
}

export function collectRecordInventory(
  input: { consumerRoot: string; roots: readonly string[] },
  fs: InventoryFs,
): Inventory {
  const consumerRoot = resolve(input.consumerRoot);
  const allRecordPaths: string[] = [];
  const records: Inventory["records"] = [];
  const visitedRoots = [...new Set(input.roots)].sort(compareCodePoints);

  const walkEntry = (absolutePath: string, relativePath: string, isRoot = false): void => {
    const kind = fs.lstat(absolutePath);
    if (kind === null) return;
    if (kind === "directory") {
      for (const name of fs.readdir(absolutePath).sort(compareCodePoints)) {
        if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
          allRecordPaths.push(`${relativePath}/${name}`);
          continue;
        }
        walkEntry(join(absolutePath, name), `${relativePath}/${name}`);
      }
      return;
    }

    allRecordPaths.push(relativePath);
    if (isRoot) return;
    if (kind !== "file" || !relativePath.endsWith(".json")) return;
    try {
      const value: unknown = JSON.parse(fs.readFile(absolutePath));
      if (typeof value !== "object" || value === null || Array.isArray(value)) return;
      const schemaId = (value as { schema_id?: unknown }).schema_id;
      if (typeof schemaId !== "string") return;
      const revision = (value as { schema_revision?: unknown }).schema_revision;
      records.push({
        path: relativePath,
        schema_id: schemaId,
        schema_revision:
          typeof revision === "number" && Number.isInteger(revision) && revision > 0
            ? revision
            : null,
      });
    } catch {
      // Keep unreadable JSON in allRecordPaths; startUpgrade/startRollback fail closed on it.
    }
  };

  for (const root of visitedRoots) {
    if (!isValidRecordRoot(root)) {
      allRecordPaths.push(root);
      continue;
    }
    const absolutePath = resolve(consumerRoot, root);
    const rel = relative(consumerRoot, absolutePath);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      allRecordPaths.push(root);
      continue;
    }
    walkEntry(absolutePath, root, true);
  }

  allRecordPaths.sort(compareCodePoints);
  records.sort((left, right) => compareCodePoints(left.path, right.path));
  return { allRecordPaths, records };
}

export function readRecordSchemaSnapshot(
  input: { runtimeRoot: string; generationId: string },
  fs: SnapshotFs,
): SnapshotRead {
  let path: string;
  try {
    path = snapshotPath(input.runtimeRoot, input.generationId);
    const raw = fs.readFile(path);
    if (raw === null) return { kind: "absent" };
    const snapshot = validateSnapshot(JSON.parse(raw) as unknown, input.generationId);
    return snapshot
      ? { kind: "ok", snapshot }
      : { kind: "invalid", findings: [{ rule: "record-schema-snapshot-invalid", subject: path }] };
  } catch {
    return {
      kind: "invalid",
      findings: [
        {
          rule: "record-schema-snapshot-invalid",
          subject: join(input.runtimeRoot, "record-schema", `${input.generationId}.json`),
        },
      ],
    };
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort(compareCodePoints)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function fsyncDirectory(path: string, fs: SnapshotPublishFs, purpose: "publish" | "delete"): void {
  const deps: DirectoryFsyncDeps = {
    platform: fs.platform,
    open: (target, flags) => fs.open(String(target), flags),
    fsync: (fd) => fs.fsync(fd),
    close: (fd) => fs.close(fd),
  };
  fsyncRuntimeDirectory(path, deps, purpose);
}

function fsyncRenamedFile(path: string, fs: SnapshotPublishFs): void {
  const deps: DirectoryFsyncDeps = {
    platform: fs.platform,
    open: (target, flags) => fs.open(String(target), flags),
    fsync: (fd) => fs.fsync(fd),
    close: (fd) => fs.close(fd),
  };
  fsyncRuntimeRenamedFile(path, deps);
}

export function publishRecordSchemaSnapshot(
  input: { runtimeRoot: string; snapshot: RecordSchemaSnapshot; operationId: string },
  fs: SnapshotPublishFs,
): { created: boolean; path: string; directoryCreated: boolean } {
  const path = snapshotPath(input.runtimeRoot, input.snapshot.generation_id);
  const directory = dirname(path);
  const content = `${canonicalJson(input.snapshot)}\n`;
  const existing = fs.readFile(path);
  if (existing !== null) {
    if (existing !== content) throw new Error("record-schema-snapshot-invalid");
    return { created: false, path, directoryCreated: false };
  }
  const directoryCreated = !fs.exists(directory);
  if (directoryCreated) fs.mkdir(directory);
  const temporary = join(directory, `.${input.snapshot.generation_id}-${input.operationId}.tmp`);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = fs.open(temporary, "wx");
    fs.write(fd, content);
    fs.fsync(fd);
    fs.close(fd);
    fd = undefined;
    fs.rename(temporary, path);
    renamed = true;
    fsyncRenamedFile(path, fs);
    fsyncDirectory(directory, fs, "publish");
    return { created: true, path, directoryCreated };
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.close(fd);
      } catch {
        // Keep the original failure; cleanup below determines whether state is indeterminate.
      }
    }
    try {
      if (renamed && fs.exists(path)) fs.remove(path);
      if (fs.exists(temporary)) fs.remove(temporary);
      if (renamed) fsyncDirectory(directory, fs, "delete");
      if (directoryCreated && fs.exists(directory) && fs.readdir(directory).length === 0)
        fs.removeDirectory(directory);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "consumer_runtime_indeterminate");
    }
    throw error;
  }
}

export function ensureReplayRecordSchemaSnapshot(input: {
  readonly runtimeRoot: string;
  readonly generationId: string;
  readonly operationId: string;
  readonly config?: RecordSchemaConfig;
  readonly platform?: NodeJS.Platform;
}): void {
  const fs = nodeSnapshotPublishFs(input.platform ?? process.platform);
  const config = input.config ?? { registry: RECORD_SCHEMA_REGISTRY, roots: RECORD_ROOTS };
  const snapshot: RecordSchemaSnapshot = {
    schema: "ut-tdd.record-schema-snapshot.v1",
    generation_id: input.generationId,
    registry: config.registry,
    record_roots: [...new Set(config.roots)].sort(compareCodePoints),
  };
  const existing = readRecordSchemaSnapshot(
    { runtimeRoot: input.runtimeRoot, generationId: input.generationId },
    fs,
  );
  if (existing.kind === "invalid")
    throw new Error("consumer_runtime_record_schema_incompatible:record-schema-snapshot-invalid");
  if (existing.kind === "ok") {
    if (
      fs.readFile(snapshotPath(input.runtimeRoot, input.generationId)) !==
      `${canonicalJson(snapshot)}\n`
    )
      throw new Error("consumer_runtime_record_schema_incompatible:record-schema-snapshot-invalid");
  } else {
    publishRecordSchemaSnapshot(
      { runtimeRoot: input.runtimeRoot, snapshot, operationId: input.operationId },
      fs,
    );
  }
}

export function removePublishedRecordSchemaSnapshot(
  published: {
    readonly created: boolean;
    readonly path: string;
    readonly directoryCreated: boolean;
  },
  fs: SnapshotPublishFs,
): void {
  if (!published.created) return;
  const directory = dirname(published.path);
  fs.remove(published.path);
  fsyncDirectory(directory, fs, "delete");
  if (published.directoryCreated && fs.readdir(directory).length === 0)
    fs.removeDirectory(directory);
}

export function checkRecordSchemaBeforeSwitch(
  input: {
    executingRegistry: SchemaRegistry;
    executingRoots: readonly string[];
    activeSnapshot: SnapshotRead;
    consumerRoot: string;
    runtimeRoot?: string;
  },
  deps: { fs: InventoryFs; gate: { proceed: (decision: UpgradeDecision) => void } },
): UpgradeDecision {
  if (input.activeSnapshot.kind === "invalid")
    return {
      allowStart: false,
      findings: input.activeSnapshot.findings,
    };
  const roots = [
    ...input.executingRoots,
    ...(input.activeSnapshot.kind === "ok" ? input.activeSnapshot.snapshot.record_roots : []),
  ];
  const installed = collectRecordInventory({ consumerRoot: input.consumerRoot, roots }, deps.fs);
  const decision = startUpgrade(
    { next: input.executingRegistry, installed },
    { proceed: deps.gate.proceed },
  );
  return decision;
}

export function buildRollbackGateInput(input: {
  targetSnapshot: SnapshotRead;
  currentSnapshot: SnapshotRead;
  executingRoots: readonly string[];
  inventoryOf: (roots: readonly string[]) => Inventory;
  backups: Backup[];
}): { target: SchemaRegistry; installed: Inventory; backups: Backup[] } | { findings: Finding[] } {
  if (input.targetSnapshot.kind === "invalid" || input.currentSnapshot.kind === "invalid")
    return {
      findings: [
        {
          rule: "record-schema-snapshot-invalid",
          subject: "record-schema",
        },
      ],
    };
  const target =
    input.targetSnapshot.kind === "ok"
      ? input.targetSnapshot.snapshot.registry
      : { registry_revision: 1 as const, families: [] };
  const roots = [
    ...input.executingRoots,
    ...(input.targetSnapshot.kind === "ok" ? input.targetSnapshot.snapshot.record_roots : []),
    ...(input.currentSnapshot.kind === "ok" ? input.currentSnapshot.snapshot.record_roots : []),
  ];
  const installed = input.inventoryOf([...new Set(roots)].sort(compareCodePoints));
  return { target, installed, backups: input.backups };
}

export function runRollbackRecordSchemaGate(
  input: Parameters<typeof buildRollbackGateInput>[0],
  gate: { proceed: (decision: ReturnType<typeof startRollback>) => void },
): ReturnType<typeof startRollback> | { allow: false; findings: Finding[] } {
  const built = buildRollbackGateInput(input);
  if ("findings" in built) return { allow: false, findings: built.findings };
  return startRollback(built, gate);
}

export function createRecordSchemaInstallHooks(input: {
  readonly config?: RecordSchemaConfig;
  readonly runtimeRoot: string;
  readonly consumerRoot: string;
  readonly operationId: string;
  readonly platform: NodeJS.Platform;
  readonly priorGeneration: () => string | undefined;
  readonly fault?: (barrier: string) => void;
}): RecordSchemaInstallHooks {
  const config = input.config ?? { registry: RECORD_SCHEMA_REGISTRY, roots: RECORD_ROOTS };
  const fs = nodeSnapshotPublishFs(input.platform);
  let published: ReturnType<typeof publishRecordSchemaSnapshot> | undefined;
  return {
    checkRecordSchema: () => {
      input.fault?.("checkRecordSchema");
      const generationId = input.priorGeneration();
      const activeSnapshot = generationId
        ? readRecordSchemaSnapshot({ runtimeRoot: input.runtimeRoot, generationId }, fs)
        : { kind: "absent" as const };
      const barriers = { count: 0 };
      const decision = checkRecordSchemaBeforeSwitch(
        {
          executingRegistry: config.registry,
          executingRoots: config.roots,
          activeSnapshot,
          consumerRoot: input.consumerRoot,
          runtimeRoot: input.runtimeRoot,
        },
        { fs: nodeInventoryFs(), gate: { proceed: () => (barriers.count += 1) } },
      );
      if (!decision.allowStart || barriers.count !== 1)
        throw new ConsumerRecordSchemaIncompatibilityError(decision.findings);
    },
    publishRecordSchemaSnapshot: (bundle) => {
      const snapshot: RecordSchemaSnapshot = {
        schema: "ut-tdd.record-schema-snapshot.v1",
        generation_id: bundle.identity.generation_id,
        registry: config.registry,
        record_roots: [...new Set(config.roots)].sort(compareCodePoints),
      };
      try {
        published = publishRecordSchemaSnapshot(
          { runtimeRoot: input.runtimeRoot, snapshot, operationId: input.operationId },
          fs,
        );
      } catch (error) {
        if (error instanceof Error && error.message === "record-schema-snapshot-invalid")
          throw new ConsumerRecordSchemaIncompatibilityError([
            { rule: "record-schema-snapshot-invalid", subject: "record-schema" },
          ]);
        throw error;
      }
      input.fault?.("publishRecordSchemaSnapshot");
    },
    cleanupPublishedRecordSchemaSnapshot: () => {
      if (!published) return;
      removePublishedRecordSchemaSnapshot(published, fs);
      published = undefined;
    },
  };
}

export function nodeInventoryFs(): InventoryFs {
  return {
    lstat(path) {
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) return "symlink";
        if (stat.isDirectory()) return "directory";
        if (stat.isFile()) return "file";
        return "other";
      } catch (error) {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      }
    },
    readdir: (path) => readdirSync(path),
    readFile: (path) => readFileSync(path, "utf8"),
  };
}
