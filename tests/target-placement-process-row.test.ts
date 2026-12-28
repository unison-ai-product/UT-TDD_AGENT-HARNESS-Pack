import { describe, expect, it } from "vitest";
import { importRepoModule } from "./support/repo-layout.ts";

type Row = Record<string, unknown>;
type Trn = { id: string; path: string; ownerIssue: number; reason: string };
interface Registry {
  TARGET_PLACEMENT_ROWS: readonly Row[];
  PRODUCTION_ROW_IDS: readonly string[];
  TRANSITIONAL_PLACEMENT_ROWS: readonly Trn[];
}
interface PlacementApi {
  checkTargetPlacementRows(input: {
    rows: readonly Row[];
    transitional: readonly Trn[];
    selectedIds: readonly string[];
  }): { ok: boolean; violations: { code: string; ids: string[] }[] };
  rowsToMoves(input: {
    rows: readonly Row[];
    transitional: readonly Trn[];
    selectedIds: readonly string[];
    trackedFiles: readonly string[];
    trackedTrees: readonly string[];
  }):
    | { ok: true; moves: { from: string; to: string; kind: string }[] }
    | { ok: false; code: string; detail: string[] };
}
interface PathMappingApi {
  mapMovedPath(
    path: string,
    moves: readonly { from: string; to: string; kind: string }[],
  ): string | undefined;
}

const registry = async () =>
  (await importRepoModule("src/schema/file-placement.ts")) as unknown as Registry;
const api = async () =>
  (await importRepoModule("src/restructure/target-placement.ts")) as unknown as PlacementApi;
const pathMapping = async () =>
  (await importRepoModule("src/restructure/reference-rewrite.ts")) as unknown as PathMappingApi;
const treesOf = (files: readonly string[]): string[] => {
  const trees = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    for (let index = 1; index < parts.length; index += 1)
      trees.add(parts.slice(0, index).join("/"));
  }
  return [...trees].sort();
};

describe("Issue #2412 process placement row", () => {
  it("CANDIDATE-U-TPREG-028: promotes all docs/process files, including G11 and G13 evidence", async () => {
    const [fp, placement, mapping] = await Promise.all([registry(), api(), pathMapping()]);
    const row = fp.TARGET_PLACEMENT_ROWS.find((candidate) => candidate.id === "TPR-079");
    expect(row).toMatchObject({
      id: "TPR-079",
      placementClass: "dev",
      form: "path",
      target: "dev/docs/process/",
      source: "docs/process/",
    });
    expect(fp.PRODUCTION_ROW_IDS).toContain("TPR-079");
    expect(
      fp.TRANSITIONAL_PLACEMENT_ROWS.some(
        (candidate) => candidate.id === "TRN-016" || candidate.path === "docs/process/",
      ),
    ).toBe(false);

    const files: string[] = [];
    for (const candidate of fp.TARGET_PLACEMENT_ROWS) {
      if (!fp.PRODUCTION_ROW_IDS.includes(candidate.id as string)) continue;
      if (candidate.id === "TPR-079") continue;
      if (candidate.form === "layer-files")
        files.push(`${candidate.sourceDir}L${candidate.fromLayer}-${candidate.id}.md`);
      else if (typeof candidate.source === "string" && candidate.source !== candidate.target)
        files.push(
          candidate.source.endsWith("/") ? `${candidate.source}fixture.md` : candidate.source,
        );
    }
    for (const trn of fp.TRANSITIONAL_PLACEMENT_ROWS)
      files.push(trn.path.endsWith("/") ? `${trn.path}fixture.md` : trn.path);
    const processFiles = [
      "docs/process/evidence/g11-uat-review-design.md",
      "docs/process/evidence/g13-post-deploy-verification-design.md",
      ...Array.from(
        { length: 26 },
        (_, index) => `docs/process/fixture-${String(index + 1).padStart(2, "0")}.md`,
      ),
    ];
    files.push(...processFiles);

    const result = placement.rowsToMoves({
      rows: fp.TARGET_PLACEMENT_ROWS,
      transitional: fp.TRANSITIONAL_PLACEMENT_ROWS,
      selectedIds: fp.PRODUCTION_ROW_IDS,
      trackedFiles: files,
      trackedTrees: treesOf(files),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const processMoves = result.moves.filter((move) => move.from === "docs/process");
    expect(processMoves).toHaveLength(1);
    expect(processMoves[0]).toEqual({
      from: "docs/process",
      to: "dev/docs/process",
      kind: "dir",
    });
    expect(processFiles.map((path) => mapping.mapMovedPath(path, result.moves))).toEqual(
      processFiles.map((path) => `dev/${path}`),
    );
  });

  it("CANDIDATE-U-TPREG-029: rejects an injected TRN-016 overlapping TPR-079", async () => {
    const [fp, placement] = await Promise.all([registry(), api()]);
    const transitional = fp.TRANSITIONAL_PLACEMENT_ROWS.filter(
      (candidate) => candidate.id !== "TRN-016",
    );
    const result = placement.checkTargetPlacementRows({
      rows: fp.TARGET_PLACEMENT_ROWS,
      transitional: [
        ...transitional,
        { id: "TRN-016", path: "docs/process/", ownerIssue: 2412, reason: "mutation" },
      ],
      selectedIds: fp.PRODUCTION_ROW_IDS,
    });
    expect(result.ok).toBe(false);
    expect(result.violations).toContainEqual({
      code: "transitional_overlap",
      ids: ["TPR-079", "TRN-016"],
    });
  });
});
