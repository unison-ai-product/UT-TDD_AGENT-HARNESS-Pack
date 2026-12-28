import { expect } from "vitest";

type Row = Record<string, unknown>;
type Trn = { id: string; path: string; ownerIssue: number; reason: string };
type Move = { from: string; to: string; kind: string };
type MakeRow = (id: string, placementClass: string, target: string, source: string | null) => Row;

export async function assertTpr056SyntheticCoverage(
  gen: (
    rows: Row[],
    files: string[],
    transitional?: Trn[],
    selectedIds?: string[],
  ) => Promise<unknown>,
  makeRow: MakeRow,
): Promise<void> {
  const security = makeRow("TPR-056", "tool-root", "SECURITY.md", "SECURITY.md");
  expect(await gen([security], ["SECURITY.md"], [], [])).toEqual({
    ok: true,
    moves: [],
    report: { transitional: [], emptyLayerRows: [] },
  });
  expect(await gen([], ["SECURITY.md"], [], [])).toEqual({
    ok: false,
    code: "coverage_gap",
    detail: ["SECURITY.md"],
  });
  expect(await gen([], ["unregistered-root.json"])).toEqual({
    ok: false,
    code: "coverage_gap",
    detail: ["unregistered-root.json"],
  });
}

export function assertTpr056ProductionPlacement(input: {
  rows: readonly Row[];
  transitional: readonly Trn[];
  selectedIds: readonly string[];
  files: readonly string[];
  treesOf: (files: readonly string[]) => string[];
  moves: readonly Move[];
  table: string;
  rowsToMoves: (input: {
    rows: readonly Row[];
    transitional: readonly Trn[];
    selectedIds: readonly string[];
    trackedFiles: readonly string[];
    trackedTrees: readonly string[];
  }) => unknown;
  classifyTargetPlacement: (input: {
    rows: readonly Row[];
    transitional: readonly Trn[];
    selectedIds: readonly string[];
    isIgnored: (path: string) => boolean;
  }) => { classify(path: string): { status: string; suggestedPaths: readonly string[] } };
}): void {
  const { rows, transitional, selectedIds, files, treesOf, moves, table } = input;
  expect(rows.find((row) => row.id === "TPR-056")).toMatchObject({
    placementClass: "tool-root",
    form: "path",
    target: "SECURITY.md",
    source: "SECURITY.md",
  });
  expect(selectedIds).toContain("TPR-056");
  expect(moves).not.toContainEqual(expect.objectContaining({ from: "SECURITY.md" }));
  expect(moves).not.toContainEqual(expect.objectContaining({ to: "SECURITY.md" }));
  expect(
    input.rowsToMoves({
      rows: rows.filter((row) => row.id !== "TPR-056"),
      transitional,
      selectedIds: selectedIds.filter((id) => id !== "TPR-056"),
      trackedFiles: files,
      trackedTrees: treesOf(files),
    }),
  ).toEqual({ ok: false, code: "coverage_gap", detail: ["SECURITY.md"] });
  const registry = input.classifyTargetPlacement({
    rows,
    transitional,
    selectedIds,
    isIgnored: () => false,
  });
  // tool-root は governed root の外なので、配置済み registry の候補先を持たない。
  expect(registry.classify("SECURITY.md")).toEqual({
    status: "outside-governed",
    suggestedPaths: [],
  });
  for (const move of moves) expect(registry.classify(move.to).status).toBe("placed");
  expect(table).toBe(
    "docs/governance/candidates/v4-roadmap/migration/issue2234-move-table-production.json",
  );
  for (const move of moves) {
    for (const end of [move.from, move.to])
      expect(table === end || table.startsWith(`${end}/`)).toBe(false);
  }
  expect(transitional.some((tr) => table.startsWith(tr.path))).toBe(true);
  const gone = [".vscode/", "docs/design/.gitkeep", "docs/test-design/.gitkeep"];
  expect(transitional.filter((tr) => gone.includes(tr.path))).toEqual([]);
  for (const path of gone.filter((g) => !g.endsWith("/")))
    expect(registry.classify(path).status).not.toBe("placed");
}
