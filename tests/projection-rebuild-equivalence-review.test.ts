/** AC-012 Green review r1 negatives (PR 2669): declared PK and independent read_failed. */
import { describe, expect, it } from "vitest";
import {
  compareProjectionRebuildRows,
  type ProjectionRebuildComparisonInput,
  type ProjectionTableRows,
} from "../src/state-db/projection-rebuild-comparison.ts";

const TABLE = "ac012_composite_fixture";

function rows(primaryKey: string[], readComplete = true): ProjectionTableRows {
  return {
    table: TABLE,
    columns: ["id", "v"],
    primaryKey,
    rows: [{ id: "a", v: "b" }],
    readComplete,
  };
}

function base(): ProjectionRebuildComparisonInput {
  return {
    sourceSnapshotIdCanonical: "snapshot-a",
    sourceSnapshotIdBefore: "snapshot-a",
    sourceSnapshotIdRebuilt: "snapshot-a",
    registeredTables: [TABLE],
    sourceMap: [
      {
        table: TABLE,
        owner: "fixture owner",
        sourceRef: "fixtures/composite.json",
        primaryKey: ["id", "v"],
        rebuildMethod: "read fixture rows",
      },
    ],
    canonicalRows: [rows(["id", "v"])],
    before: [rows(["id", "v"])],
    rebuilt: [rows(["id", "v"])],
  };
}

describe("#1128 AC-012 review r1 negatives", () => {
  it("passes a composite PK declared identically everywhere", () => {
    expect(compareProjectionRebuildRows(base())).toMatchObject({ ok: true, complete: true });
  });

  it("rejects an input PK that differs from the declared PK order as read_failed", () => {
    const input = { ...base(), before: [rows(["v", "id"])] };
    const result = compareProjectionRebuildRows(input);
    expect(result).toMatchObject({ ok: false, complete: false, dbOnlyCount: 0 });
    expect(result.findings).toEqual([
      expect.objectContaining({ kind: "read_failed", table: TABLE }),
    ]);
    expect(result.findings[0]?.reason).toContain("before");
    expect(result.findings.some((f) => f.kind === "existing_only")).toBe(false);
  });

  it("keeps the source-specific read_failed when source_unmapped co-occurs", () => {
    const input = base();
    const [source] = input.sourceMap;
    if (!source) throw new Error("fixture");
    input.sourceMap = [{ ...source, owner: "" }];
    input.before = [rows(["id", "v"], false)];
    const result = compareProjectionRebuildRows(input);
    expect(result).toMatchObject({ ok: false, complete: false });
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "source_unmapped" }));
    const failed = result.findings.find((f) => f.kind === "read_failed" && f.table === TABLE);
    expect(failed?.reason).toContain("before");
    expect(failed?.reason).not.toContain("rebuilt");
  });
});
