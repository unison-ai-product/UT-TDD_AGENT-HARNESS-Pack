/** AC-012 Red per dev/docs/design/harness/L6-function-design/ac012-projection-rebuild-equivalence.md. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { openHarnessDb } from "../src/state-db/index.ts";
import { specifierFrom } from "./support/repo-layout.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type ProjectionTableRows = {
  table: string;
  columns: string[];
  primaryKey: string[];
  rows: ProjectionRow[];
  readComplete: boolean;
};
type ProjectionValue = null | boolean | number | string | Uint8Array;
type ProjectionRow = Record<string, ProjectionValue>;
type ProjectionRebuildComparisonInput = {
  sourceSnapshotIdCanonical: string;
  sourceSnapshotIdBefore: string;
  sourceSnapshotIdRebuilt: string;
  registeredTables: string[];
  sourceMap: Array<{
    table: string;
    owner: string;
    sourceRef: string;
    primaryKey: string[];
    rebuildMethod: string;
  }>;
  canonicalRows: ProjectionTableRows[];
  before: ProjectionTableRows[];
  rebuilt: ProjectionTableRows[];
};
type ProjectionRebuildComparison = {
  ok: boolean;
  complete: boolean;
  sourceSnapshotId: string;
  comparedTables: string[];
  dbOnlyCount: number;
  findings: Array<Record<string, unknown>>;
};
type ComparatorModule = {
  compareProjectionRebuildRows?: (
    input: ProjectionRebuildComparisonInput,
  ) => ProjectionRebuildComparison;
};

const MODULE_PATH = "src/state-db/projection-rebuild-comparison.ts";
const TEST_PATH = "dev/tests/projection-rebuild-equivalence-red.test.ts";
const MODULE_SPEC = specifierFrom(TEST_PATH, MODULE_PATH);
const TABLE = "ac012_projection_fixture";
const COLUMNS = ["entry_id", "status", "attempt"];
type FixtureEntry = { entry_id: string; status: string; attempt: number | string };
const ENTRIES: FixtureEntry[] = [
  { entry_id: "candidate-a", status: "open", attempt: 1 },
  { entry_id: "candidate-b", status: "accepted", attempt: 2 },
];
const tempRoots: string[] = [];

afterAll(() => {
  for (const tempRoot of tempRoots) rmSync(tempRoot, { recursive: true, force: true });
});

function moduleUrlAt(syntheticRoot: string): URL {
  return new URL(MODULE_SPEC, pathToFileURL(join(syntheticRoot, TEST_PATH)));
}

async function importModuleAt(syntheticRoot: string): Promise<unknown> {
  return await import(/* @vite-ignore */ moduleUrlAt(syntheticRoot).href);
}

async function loadComparator(): Promise<Partial<ComparatorModule>> {
  const snapshotRoot = headSnapshotRoot();
  if (!existsSync(join(snapshotRoot, MODULE_PATH))) return {};
  return (await importModuleAt(snapshotRoot)) as Partial<ComparatorModule>;
}

async function compare(
  input: ProjectionRebuildComparisonInput,
): Promise<ProjectionRebuildComparison> {
  const module = await loadComparator();
  expect(module.compareProjectionRebuildRows).toBeTypeOf("function");
  return (
    module.compareProjectionRebuildRows as NonNullable<
      ComparatorModule["compareProjectionRebuildRows"]
    >
  )(input);
}

function expectContentMismatch(result: ProjectionRebuildComparison, column: string): void {
  expect(result.ok).toBe(false);
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      table: TABLE,
      key: { entry_id: "candidate-a" },
      kind: "content_mismatch",
      columns: [column],
    }),
  );
}

function makeSourceFixture(entries: readonly FixtureEntry[] = ENTRIES) {
  const sourceFixtureRoot = mkdtempSync(join(tmpdir(), "ut-tdd-ac012-source-"));
  tempRoots.push(sourceFixtureRoot);
  const fixtureDir = join(sourceFixtureRoot, "fixtures");
  mkdirSync(fixtureDir, { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(entries)}\n`, "utf8");
  writeFileSync(join(fixtureDir, "projection.json"), bytes);
  const sourceRows = JSON.parse(
    readFileSync(join(fixtureDir, "projection.json"), "utf8"),
  ) as FixtureEntry[];
  const sourceSnapshotId = createHash("sha256").update(bytes).digest("hex");
  const canonical: ProjectionTableRows = {
    table: TABLE,
    columns: [...COLUMNS],
    primaryKey: ["entry_id"],
    rows: sourceRows,
    readComplete: true,
  };
  return { sourceSnapshotId, canonical, entries: sourceRows };
}

function makeMemoryProjection(
  entries: readonly Record<string, null | boolean | number | string | Uint8Array>[],
  columns = COLUMNS,
) {
  const db = openHarnessDb(":memory:");
  db.exec(`CREATE TABLE ${TABLE} (entry_id TEXT PRIMARY KEY, status, attempt)`);
  const insert = db.prepare(`INSERT INTO ${TABLE} (entry_id, status, attempt) VALUES (?, ?, ?)`);
  for (const row of entries) insert.run(row.entry_id, row.status, row.attempt);
  const rows = db.prepare(`SELECT ${columns.join(", ")} FROM ${TABLE}`).all() as Record<
    string,
    null | boolean | number | string | Uint8Array
  >[];
  return {
    db,
    projection: {
      table: TABLE,
      columns: [...columns],
      primaryKey: ["entry_id"],
      rows,
      readComplete: true,
    } satisfies ProjectionTableRows,
  };
}

function makeInput(
  sourceSnapshotId: string,
  canonical: ProjectionTableRows,
  before: ProjectionTableRows,
  rebuilt: ProjectionTableRows,
): ProjectionRebuildComparisonInput {
  return {
    sourceSnapshotIdCanonical: sourceSnapshotId,
    sourceSnapshotIdBefore: sourceSnapshotId,
    sourceSnapshotIdRebuilt: sourceSnapshotId,
    registeredTables: [TABLE],
    sourceMap: [
      {
        table: TABLE,
        owner: "AC-012 isolated source fixture",
        sourceRef: "fixtures/projection.json",
        primaryKey: ["entry_id"],
        rebuildMethod: "read fixture rows into a separate in-memory DB",
      },
    ],
    canonicalRows: [canonical],
    before: [before],
    rebuilt: [rebuilt],
  };
}

describe("#1128 CANDIDATE-U-DBREBUILD-001..007 (AC-012 Red)", () => {
  it("loads the comparator cleanly if it exists at the measured HEAD", async () => {
    const module = await loadComparator();
    if (existsSync(join(headSnapshotRoot(), MODULE_PATH))) {
      expect(module.compareProjectionRebuildRows).toBeTypeOf("function");
    } else {
      expect(module).toEqual({});
    }
  });

  it("resolves MODULE_SPEC to src/state-db under a synthetic repository fixture", async () => {
    const moduleFixtureRoot = mkdtempSync(join(tmpdir(), "ut-tdd-ac012-module-resolution-"));
    try {
      mkdirSync(dirname(join(moduleFixtureRoot, TEST_PATH)), { recursive: true });
      mkdirSync(dirname(join(moduleFixtureRoot, MODULE_PATH)), { recursive: true });
      writeFileSync(join(moduleFixtureRoot, TEST_PATH), "// synthetic import anchor\n");
      writeFileSync(
        join(moduleFixtureRoot, MODULE_PATH),
        'export const resolutionMarker = "ac012-synthetic-module";\n',
      );
      const resolved = moduleUrlAt(moduleFixtureRoot);
      expect(fileURLToPath(resolved)).toBe(join(moduleFixtureRoot, MODULE_PATH));
      await expect(importModuleAt(moduleFixtureRoot)).resolves.toMatchObject({
        resolutionMarker: "ac012-synthetic-module",
      });
    } finally {
      rmSync(moduleFixtureRoot, { recursive: true, force: true });
    }
  });

  it("001: compares every source/before/rebuilt value; independent DBs and row/column order do not matter", async () => {
    const source = makeSourceFixture();
    const beforeDb = makeMemoryProjection([...source.entries].reverse());
    const rebuiltDb = makeMemoryProjection(source.entries, ["attempt", "entry_id", "status"]);
    try {
      expect(beforeDb.db).not.toBe(rebuiltDb.db);
      const input = makeInput(
        source.sourceSnapshotId,
        source.canonical,
        beforeDb.projection,
        rebuiltDb.projection,
      );
      const original = structuredClone(input);
      const result = await compare(input);
      expect(result).toMatchObject({ ok: true, complete: true, dbOnlyCount: 0, findings: [] });
      expect(result.comparedTables).toEqual([TABLE]);
      expect(input).toEqual(original);
    } finally {
      beforeDb.db.close();
      rebuiltDb.db.close();
    }
  });

  it("002: reports same-key value and type mismatches with the exact columns", async () => {
    const source = makeSourceFixture();
    const beforeDb = makeMemoryProjection(source.entries);
    const changed = source.entries.map((entry) =>
      entry.entry_id === "candidate-a" ? { ...entry, status: "rejected" } : entry,
    );
    const rebuiltDb = makeMemoryProjection(changed);
    try {
      const result = await compare(
        makeInput(
          source.sourceSnapshotId,
          source.canonical,
          beforeDb.projection,
          rebuiltDb.projection,
        ),
      );
      expectContentMismatch(result, "status");

      const beforeChangedDb = makeMemoryProjection(
        source.entries.map((entry) =>
          entry.entry_id === "candidate-a" ? { ...entry, status: "before-only" } : entry,
        ),
      );
      const canonicalRebuiltDb = makeMemoryProjection(source.entries);
      try {
        const result = await compare(
          makeInput(
            source.sourceSnapshotId,
            source.canonical,
            beforeChangedDb.projection,
            canonicalRebuiltDb.projection,
          ),
        );
        expect(result).toMatchObject({ ok: false, dbOnlyCount: 0 });
        expectContentMismatch(result, "status");
      } finally {
        beforeChangedDb.db.close();
        canonicalRebuiltDb.db.close();
      }

      const typeChanged = source.entries.map((entry) =>
        entry.entry_id === "candidate-a" ? { ...entry, attempt: "1" } : entry,
      );
      const typeDb = makeMemoryProjection(typeChanged);
      try {
        const typeResult = await compare(
          makeInput(
            source.sourceSnapshotId,
            source.canonical,
            beforeDb.projection,
            typeDb.projection,
          ),
        );
        expectContentMismatch(typeResult, "attempt");
      } finally {
        typeDb.db.close();
      }
    } finally {
      beforeDb.db.close();
      rebuiltDb.db.close();
    }
  });

  it("003: counts an existing-only ghost row as DB-only and fails", async () => {
    const source = makeSourceFixture();
    const beforeDb = makeMemoryProjection([
      ...source.entries,
      { entry_id: "db-only-ghost", status: "open", attempt: 99 },
    ]);
    const rebuiltDb = makeMemoryProjection(source.entries);
    try {
      const result = await compare(
        makeInput(
          source.sourceSnapshotId,
          source.canonical,
          beforeDb.projection,
          rebuiltDb.projection,
        ),
      );
      expect(result).toMatchObject({ ok: false, complete: true, dbOnlyCount: 1 });
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          table: TABLE,
          key: { entry_id: "db-only-ghost" },
          kind: "existing_only",
        }),
      );
    } finally {
      beforeDb.db.close();
      rebuiltDb.db.close();
    }
  });

  it("005: distinguishes all nonzero PK-presence patterns and counts DB-only keys", async () => {
    const source = makeSourceFixture();
    const canonicalRows = [
      ...source.entries,
      { entry_id: "before-missing-rebuilt", status: "accepted", attempt: 20 },
      { entry_id: "rebuilt-missing-before", status: "accepted", attempt: 21 },
    ];
    const sourceWithCases = makeSourceFixture(canonicalRows);
    const beforeDb = makeMemoryProjection([
      ...sourceWithCases.entries.filter((entry) => entry.entry_id !== "rebuilt-missing-before"),
      { entry_id: "before-only", status: "open", attempt: 10 },
      { entry_id: "database-only", status: "open", attempt: 11 },
    ]);
    const rebuiltDb = makeMemoryProjection([
      ...sourceWithCases.entries.filter((entry) => entry.entry_id !== "before-missing-rebuilt"),
      { entry_id: "rebuilt-only", status: "open", attempt: 12 },
      { entry_id: "database-only", status: "open", attempt: 11 },
    ]);
    try {
      const result = await compare(
        makeInput(
          sourceWithCases.sourceSnapshotId,
          sourceWithCases.canonical,
          beforeDb.projection,
          rebuiltDb.projection,
        ),
      );
      expect(result.ok).toBe(false);
      expect(result.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "existing_only", key: { entry_id: "before-only" } }),
          expect.objectContaining({ kind: "rebuilt_only", key: { entry_id: "rebuilt-only" } }),
          expect.objectContaining({
            kind: "existing_only",
            key: { entry_id: "before-missing-rebuilt" },
          }),
          expect.objectContaining({
            kind: "rebuilt_only",
            key: { entry_id: "rebuilt-missing-before" },
          }),
          expect.objectContaining({ kind: "database_only", key: { entry_id: "database-only" } }),
        ]),
      );
      expect(result.dbOnlyCount).toBe(2);
    } finally {
      beforeDb.db.close();
      rebuiltDb.db.close();
    }
  });

  it("006: reports a canonical-only PK omitted from both databases", async () => {
    const source = makeSourceFixture([
      ...ENTRIES,
      { entry_id: "canonical-only", status: "accepted", attempt: 20 },
    ]);
    const beforeDb = makeMemoryProjection(ENTRIES);
    const rebuiltDb = makeMemoryProjection(ENTRIES);
    try {
      const result = await compare(
        makeInput(
          source.sourceSnapshotId,
          source.canonical,
          beforeDb.projection,
          rebuiltDb.projection,
        ),
      );
      expect(result).toMatchObject({
        ok: false,
        complete: true,
        sourceSnapshotId: source.sourceSnapshotId,
        dbOnlyCount: 0,
      });
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          table: TABLE,
          key: { entry_id: "canonical-only" },
          kind: "canonical_only",
        }),
      );
    } finally {
      beforeDb.db.close();
      rebuiltDb.db.close();
    }
  });

  it("007: rejects before/rebuilt agreement when both differ from the canonical value", async () => {
    const source = makeSourceFixture([
      ...ENTRIES,
      { entry_id: "same-stale-row", status: "accepted", attempt: 30 },
    ]);
    const staleDb = makeMemoryProjection([
      ...source.entries.filter((entry) => entry.entry_id !== "same-stale-row"),
      { entry_id: "same-stale-row", status: "rejected", attempt: 30 },
    ]);
    const secondStaleDb = makeMemoryProjection([
      ...source.entries.filter((entry) => entry.entry_id !== "same-stale-row"),
      { entry_id: "same-stale-row", status: "rejected", attempt: 30 },
    ]);
    try {
      const result = await compare(
        makeInput(
          source.sourceSnapshotId,
          source.canonical,
          staleDb.projection,
          secondStaleDb.projection,
        ),
      );
      expect(result).toMatchObject({ ok: false, complete: true, dbOnlyCount: 0 });
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          table: TABLE,
          key: { entry_id: "same-stale-row" },
          kind: "content_mismatch",
          columns: ["status"],
        }),
      );
    } finally {
      staleDb.db.close();
      secondStaleDb.db.close();
    }
  });
});
