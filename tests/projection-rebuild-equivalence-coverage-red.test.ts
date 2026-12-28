/** AC-012 CANDIDATE-U-DBREBUILD-004 coverage oracles. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { specifierFrom } from "./support/repo-layout.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

type Rows = {
  table: string;
  columns: string[];
  primaryKey: string[];
  rows: Array<Record<string, null | boolean | number | string | Uint8Array>>;
  readComplete: boolean;
};
type Input = {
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
  canonicalRows: Rows[];
  before: Rows[];
  rebuilt: Rows[];
};
type Result = {
  ok: boolean;
  complete: boolean;
  sourceSnapshotId: string;
  findings: Array<Record<string, unknown>>;
};
const TABLE = "ac012_projection_fixture";
const UNKNOWN = "unregistered_fixture_table";
const MODULE = "src/state-db/projection-rebuild-comparison.ts";
const TEST_PATH = "dev/tests/projection-rebuild-equivalence-red.test.ts";
const root = headSnapshotRoot();

async function compare(input: Input): Promise<Result> {
  const path = join(root, MODULE);
  if (!existsSync(path)) throw new Error("Comparator is absent at measured HEAD");
  const url = new URL(specifierFrom(TEST_PATH, MODULE), pathToFileURL(join(root, TEST_PATH)));
  const module = (await import(/* @vite-ignore */ url.href)) as {
    compareProjectionRebuildRows?: (input: Input) => Result;
  };
  const compareRows = module.compareProjectionRebuildRows;
  expect(compareRows).toBeTypeOf("function");
  if (!compareRows) throw new Error("Comparator export is absent");
  return compareRows(input);
}

function rows(table = TABLE, readComplete = true): Rows {
  return {
    table,
    columns: ["entry_id", "status", "attempt"],
    primaryKey: ["entry_id"],
    rows: [{ entry_id: "candidate-a", status: "open", attempt: 1 }],
    readComplete,
  };
}

function base(): Input {
  const row = rows();
  return {
    sourceSnapshotIdCanonical: "snapshot-a",
    sourceSnapshotIdBefore: "snapshot-a",
    sourceSnapshotIdRebuilt: "snapshot-a",
    registeredTables: [TABLE],
    sourceMap: [
      {
        table: TABLE,
        owner: "AC-012 isolated source fixture",
        sourceRef: "fixtures/projection.json",
        primaryKey: ["entry_id"],
        rebuildMethod: "read fixture rows",
      },
    ],
    canonicalRows: [row],
    before: [row],
    rebuilt: [row],
  };
}

function expectGlobalSnapshotMismatch(result: Result): void {
  expect(result.findings).toContainEqual(
    expect.objectContaining({ kind: "source_snapshot_mismatch" }),
  );
  const finding = result.findings.find(
    (candidate) => candidate.kind === "source_snapshot_mismatch",
  );
  expect(finding?.table).toBeUndefined();
}

describe("#1128 CANDIDATE-U-DBREBUILD-004 (AC-012 Red)", () => {
  for (const source of ["Canonical", "Before", "Rebuilt"] as const) {
    it(`rejects an empty ${source} snapshot ID independently`, async () => {
      const input = base();
      input[`sourceSnapshotId${source}`] = "";
      const result = await compare(input);
      expect(result).toMatchObject({
        ok: false,
        complete: false,
        sourceSnapshotId: input.sourceSnapshotIdCanonical,
      });
      expectGlobalSnapshotMismatch(result);
    });
  }

  for (const source of ["Canonical", "Before", "Rebuilt"] as const) {
    it(`rejects a changed ${source} snapshot ID independently`, async () => {
      const input = base();
      input[`sourceSnapshotId${source}`] = `changed-${source}`;
      const result = await compare(input);
      expect(result).toMatchObject({
        ok: false,
        complete: false,
        sourceSnapshotId: input.sourceSnapshotIdCanonical,
      });
      expectGlobalSnapshotMismatch(result);
    });
  }

  it("rejects three equal but empty snapshot IDs", async () => {
    const result = await compare({
      ...base(),
      sourceSnapshotIdCanonical: "",
      sourceSnapshotIdBefore: "",
      sourceSnapshotIdRebuilt: "",
    });
    expect(result).toMatchObject({ ok: false, complete: false, sourceSnapshotId: "" });
    expectGlobalSnapshotMismatch(result);
  });

  const cases: Array<{ name: string; mutate: (input: Input) => Input }> = [
    {
      name: "registered table without source mapping",
      mutate: (i) => ({ ...i, registeredTables: [TABLE, UNKNOWN] }),
    },
    {
      name: "source mapping without owner and source reference",
      mutate: (i) => ({
        ...i,
        sourceMap: [
          {
            table: TABLE,
            owner: "",
            sourceRef: "",
            primaryKey: ["entry_id"],
            rebuildMethod: "read fixture rows",
          },
        ],
      }),
    },
    {
      name: "unregistered sourceMap table",
      mutate: (i) => ({
        ...i,
        sourceMap: [
          ...i.sourceMap,
          {
            table: UNKNOWN,
            owner: "unregistered fixture",
            sourceRef: "fixtures/unknown.json",
            primaryKey: ["entry_id"],
            rebuildMethod: "read fixture rows",
          },
        ],
      }),
    },
    {
      name: "unregistered canonical table",
      mutate: (i) => ({ ...i, canonicalRows: [...i.canonicalRows, rows(UNKNOWN)] }),
    },
    {
      name: "unregistered before table",
      mutate: (i) => ({ ...i, before: [...i.before, rows(UNKNOWN)] }),
    },
    {
      name: "unregistered rebuilt table",
      mutate: (i) => ({ ...i, rebuilt: [...i.rebuilt, rows(UNKNOWN)] }),
    },
    {
      name: "duplicate registered table",
      mutate: (i) => ({ ...i, registeredTables: [TABLE, TABLE] }),
    },
    {
      name: "duplicate sourceMap table",
      mutate: (i) => ({ ...i, sourceMap: [...i.sourceMap, ...i.sourceMap] }),
    },
    {
      name: "duplicate canonical table",
      mutate: (i) => ({ ...i, canonicalRows: [...i.canonicalRows, ...i.canonicalRows] }),
    },
    {
      name: "duplicate before table",
      mutate: (i) => ({ ...i, before: [...i.before, ...i.before] }),
    },
    {
      name: "duplicate rebuilt table",
      mutate: (i) => ({ ...i, rebuilt: [...i.rebuilt, ...i.rebuilt] }),
    },
    { name: "missing registered table", mutate: (i) => ({ ...i, registeredTables: [] }) },
    { name: "missing sourceMap table", mutate: (i) => ({ ...i, sourceMap: [] }) },
    { name: "missing canonical table", mutate: (i) => ({ ...i, canonicalRows: [] }) },
    { name: "missing before table", mutate: (i) => ({ ...i, before: [] }) },
    { name: "missing rebuilt table", mutate: (i) => ({ ...i, rebuilt: [] }) },
  ];
  for (const { name, mutate } of cases) {
    it(`rejects ${name} as source_unmapped`, async () => {
      const result = await compare(mutate(base()));
      expect(result).toMatchObject({ ok: false, complete: false });
      expect(result.findings).toContainEqual(expect.objectContaining({ kind: "source_unmapped" }));
      if (name.startsWith("unregistered ")) {
        expect(result.findings).toContainEqual(
          expect.objectContaining({ kind: "source_unmapped", table: UNKNOWN }),
        );
      }
    });
  }

  for (const source of ["canonical", "before", "rebuilt"] as const) {
    it(`read_failed identifies ${source} source and table`, async () => {
      const input = base();
      if (source === "canonical") input.canonicalRows = [rows(TABLE, false)];
      if (source === "before") input.before = [rows(TABLE, false)];
      if (source === "rebuilt") input.rebuilt = [rows(TABLE, false)];
      const result = await compare(input);
      expect(result).toMatchObject({ ok: false, complete: false });
      const finding = result.findings.find((f) => f.kind === "read_failed" && f.table === TABLE);
      expect(result.findings).toContainEqual(expect.objectContaining({ kind: "read_failed" }));
      expect(finding).toBeDefined();
      expect(finding?.reason).toEqual(expect.stringContaining(source));
      for (const otherSource of ["canonical", "before", "rebuilt"] as const) {
        if (otherSource !== source) {
          expect(finding?.reason).not.toEqual(expect.stringContaining(otherSource));
        }
      }
    });
  }
});
