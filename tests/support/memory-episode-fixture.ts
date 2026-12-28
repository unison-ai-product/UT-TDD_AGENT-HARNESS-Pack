/** #963 のエピソード退避テストが共有する、隔離した temp repo と projection DB の fixture。 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll } from "vitest";
import {
  type MemoryKind,
  memoryFileNameFor,
  memoryIdFor,
  parseMemoryFile,
} from "../../src/memory/index.ts";
import { type MemoryArchiveDbPort, retireMemoryEpisodes } from "../../src/memory/service.ts";
import {
  createTableSql,
  HARNESS_DB_TABLE_BY_NAME,
  SCHEMA_VERSION,
} from "../../src/schema/harness-db.ts";
import { gitTextTrimmedWindowsHidden as git } from "./git.ts";
import { ensureTrackedProjectIdentity } from "./project-identity-fixture.ts";
import { removeTestTree } from "./temp-tree.ts";

const nodeRequire = createRequire(resolve("package.json"));
export const NOW = "2026-10-20T00:00:00.000Z";
export const REPO = "example/repo";
export const MANIFEST = join(".ut-tdd", "archive", "memory-episodes", "manifest.jsonl");
const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) removeTestTree(root);
});

type RetireInput = Parameters<typeof retireMemoryEpisodes>[0];
type RetirePorts = Omit<NonNullable<Parameters<typeof retireMemoryEpisodes>[1]>, "db">;

/** temp repo 自身の隔離 harness.db に束縛した MemoryArchiveDbPort (実 repo の DB は開かない)。 */
export function isolatedDbPort(root: string): MemoryArchiveDbPort {
  const dbPath = join(root, ".ut-tdd", "harness.db");
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options?: { readOnly: boolean },
    ) => {
      prepare(sql: string): {
        get(...args: unknown[]): Record<string, unknown> | undefined;
        run(...args: unknown[]): { changes: number | bigint };
      };
      close(): void;
    };
  };
  return {
    inspectEntry({ memoryId, sourcePath, contentHash }) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
        if (version !== SCHEMA_VERSION) return { status: "schema_unready" };
        const table = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'",
          )
          .get();
        if (!table) return { status: "schema_unready" };
        const row = db
          .prepare(
            "SELECT memory_id, source_path, content_hash FROM memory_entries WHERE memory_id = ?",
          )
          .get(memoryId);
        if (!row) return { status: "row_absent" };
        return row.source_path === sourcePath && row.content_hash === contentHash
          ? { status: "match" }
          : { status: "row_mismatch" };
      } finally {
        db.close();
      }
    },
    deleteEntryRow({ memoryId, sourcePath }) {
      const db = new DatabaseSync(dbPath);
      try {
        const result = db
          .prepare("DELETE FROM memory_entries WHERE memory_id = ? AND source_path = ?")
          .run(memoryId, sourcePath);
        return { deleted: Number(result.changes) };
      } finally {
        db.close();
      }
    },
  };
}

export function retire(input: RetireInput, ports: RetirePorts = {}) {
  return retireMemoryEpisodes(input, { ...ports, db: isolatedDbPort(input.repoRoot) });
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function tempRepo(): string {
  // Windows CI の tmpdir は 8.3 短縮名 (RUNNER~1) を返し git の toplevel (長名) と不一致になるため native で正規化する。
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ut-tdd-memepi-archive-")));
  tempRoots.push(root);
  ensureTrackedProjectIdentity(root, REPO);
  git(root, ["branch", "-M", "main"]);
  mkdirSync(join(root, ".ut-tdd", "memory"), { recursive: true });
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (
      path: string,
    ) => {
      exec(sql: string): void;
      close(): void;
    };
  };
  const db = new DatabaseSync(join(root, ".ut-tdd", "harness.db"));
  try {
    const table = HARNESS_DB_TABLE_BY_NAME.get("memory_entries");
    if (!table) throw new Error("memory_entries table definition is required");
    db.exec(createTableSql(table));
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  } finally {
    db.close();
  }
  return root;
}

export function addMergeCommit(root: string, pr: number): string {
  git(root, ["checkout", "-qb", `branch-${pr}`]);
  git(root, ["commit", "--allow-empty", "-qm", `branch work for pull request #${pr}`]);
  git(root, ["checkout", "-q", "main"]);
  git(root, [
    "merge",
    "--no-ff",
    "-m",
    `Merge pull request #${pr} from example/branch-${pr}`,
    `branch-${pr}`,
  ]);
  return git(root, ["rev-parse", "HEAD"]);
}

export interface Seeded {
  memoryId: string;
  sourcePath: string;
  absolute: string;
}

/** untracked な memory を実 file + 隔離 projection DB 行として置く。`lifecycle` は frontmatter に足す行。 */
export function seedMemory(
  root: string,
  input: { kind: MemoryKind; title: string; lifecycle: string[] },
): Seeded {
  const { kind, title } = input;
  const memoryId = memoryIdFor({ kind, title });
  const sourcePath = join(".ut-tdd", "memory", memoryFileNameFor(kind, memoryId)).replaceAll(
    "\\",
    "/",
  );
  const absolute = join(root, sourcePath);
  const text = [
    "---",
    `memory_id: ${memoryId}`,
    `kind: ${kind}`,
    `title: ${title}`,
    "updated_at: 2026-10-01T00:00:00.000Z",
    ...input.lifecycle,
    "---",
    "",
    `${title} body.`,
    "",
  ].join("\n");
  writeFileSync(absolute, text, "utf8");
  const entry = parseMemoryFile(root, sourcePath);
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (
      path: string,
    ) => {
      prepare(sql: string): { run(...params: unknown[]): unknown };
      close(): void;
    };
  };
  const db = new DatabaseSync(join(root, ".ut-tdd", "harness.db"));
  try {
    db.prepare(
      "INSERT INTO memory_entries (memory_id, kind, title, body, tags, source_path, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      entry.memory_id,
      entry.kind,
      entry.title,
      entry.body,
      entry.tags.join(","),
      entry.source_path,
      entry.updated_at,
      entry.content_hash,
    );
  } finally {
    db.close();
  }
  return { memoryId, sourcePath, absolute };
}

/** untracked な declared episode を置く。 */
export function seedEpisode(root: string, title: string, boundTo: string[]): Seeded {
  return seedMemory(root, {
    kind: "project",
    title,
    lifecycle: [
      "lifecycle: episode",
      "lifecycle_source: declared",
      "bound_to:",
      ...boundTo.map((url) => `  - ${url}`),
    ],
  });
}

export function dbHasRow(root: string, memoryId: string): boolean {
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options: { readOnly: true },
    ) => { prepare(sql: string): { get(...p: unknown[]): unknown }; close(): void };
  };
  const db = new DatabaseSync(join(root, ".ut-tdd", "harness.db"), { readOnly: true });
  try {
    return (
      db.prepare("SELECT 1 FROM memory_entries WHERE memory_id = ?").get(memoryId) !== undefined
    );
  } finally {
    db.close();
  }
}

export function manifestLines(root: string): string[] {
  const path = join(root, MANIFEST);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "");
}

export function memoryRowsJson(root: string, memoryId: string): string {
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options: { readOnly: true },
    ) => { prepare(sql: string): { all(...p: unknown[]): unknown[] }; close(): void };
  };
  const db = new DatabaseSync(join(root, ".ut-tdd", "harness.db"), { readOnly: true });
  try {
    return JSON.stringify(
      db.prepare("SELECT * FROM memory_entries WHERE memory_id = ?").all(memoryId),
    );
  } finally {
    db.close();
  }
}
