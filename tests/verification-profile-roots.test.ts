import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recommendVerificationProfiles } from "../src/lint/verification-profile.ts";
import { mapMovedPath } from "../src/restructure/reference-candidates.ts";
import type { MoveEntry } from "../src/restructure/reference-scan.ts";
import { PRODUCTION_MOVE_TABLE_PATH } from "../src/schema/file-placement-table.ts";
import { placedDocId } from "../src/shared/dual-root-docs.ts";
import { logicalName } from "../src/shared/logical-scan.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const repoRoot = headSnapshotRoot();
const table = JSON.parse(readFileSync(join(repoRoot, PRODUCTION_MOVE_TABLE_PATH), "utf8")) as {
  moves: MoveEntry[];
};
const reversed: MoveEntry[] = table.moves.map((m) => ({ ...m, from: m.to, to: m.from }));

function trackedPaths(): string[] {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
}

/** 移動前の path と写像後の path の組。移動の前後どちらの tree でも同じ組になる。 */
function movePairs(paths: readonly string[]): { before: string; after: string }[] {
  return paths.map((path) => {
    // 移動表の基点より後に増えた file は表に無いので、論理名と配置表の文書 ID で写す。
    const before = mapMovedPath(path, reversed) ?? logicalName(path);
    return { before, after: mapMovedPath(before, table.moves) ?? placedDocId(before) };
  });
}

/** path ごとの候補 ID と発火条件。path 文字列は比較に含めない。 */
function outcome(path: string): { ids: string[]; signals: string[] } {
  const { recommendations } = recommendVerificationProfiles([path]);
  return {
    ids: recommendations.map((r) => r.profile.id),
    signals: [...new Set(recommendations.flatMap((r) => r.signals))].sort(),
  };
}

describe("verification profile recommendation across the directory restructure", () => {
  it("gives every tracked file the same profiles and signals before and after the move", () => {
    const moved = movePairs(trackedPaths()).filter(({ before, after }) => before !== after);
    for (const root of ["tests/", "docs/design/", "docs/governance/", "docs/process/"]) {
      expect(moved.filter(({ before }) => before.startsWith(root)).length).toBeGreaterThan(0);
    }

    const differences = moved.filter(
      ({ before, after }) => JSON.stringify(outcome(before)) !== JSON.stringify(outcome(after)),
    );
    expect(differences).toEqual([]);
  });

  // 逆写像が効かない path は before と after が同じになり、上の比較から黙って落ちる。
  it("compares the same files whether the tree is listed before or after the move", () => {
    const tracked = trackedPaths();
    const pairs = movePairs(tracked);
    expect(movePairs(pairs.map(({ before }) => before))).toEqual(pairs);
    expect(movePairs(pairs.map(({ after }) => after))).toEqual(pairs);

    const compared = new Set(
      pairs.filter((p) => p.before !== p.after).flatMap((p) => [p.before, p.after]),
    );
    // 移動表にある file と、表の基点より後に増えて置き場が変わる file。
    const movable = tracked.filter(
      (path) =>
        (mapMovedPath(path, table.moves) ?? mapMovedPath(path, reversed)) !== undefined ||
        logicalName(path) !== path ||
        placedDocId(path) !== path,
    );
    expect(movable.length).toBeGreaterThan(0);
    expect(movable.filter((path) => !compared.has(path))).toEqual([]);
  });

  // 上の比較は両側とも空なら通るため、代表 path の期待値を直接固定する。
  it.each([
    ["tests/a.test.ts", ["source_change"]],
    ["dev/tests/a.test.ts", ["source_change"]],
    ["docs/process/gates.md", ["doc_backprop", "external_issue", "workflow_policy"]],
    ["dev/docs/process/gates.md", ["doc_backprop", "external_issue", "workflow_policy"]],
    ["docs/governance/README.md", ["doc_backprop"]],
    ["dev/docs/governance/README.md", ["doc_backprop"]],
    ["docs/adr/ADR-001.md", ["doc_backprop"]],
    ["docs/design/harness/L5-detailed-design/physical-data.md", ["db_integration", "doc_backprop"]],
    [
      "dev/docs/design/harness/L5-detailed-design/physical-data.md",
      ["db_integration", "doc_backprop"],
    ],
    ["dev/src/a.ts", []],
  ])("classifies %s", (path, signals) => {
    expect(outcome(path).signals).toEqual(signals);
  });

  it("keeps the physical path in the result", () => {
    const path = "dev/docs/process/gates.md";
    const result = recommendVerificationProfiles([path]);

    expect(result.changedFiles).toEqual([path]);
    expect(result.recommendations.flatMap((r) => r.changedFiles)).toContain(path);
    expect(result.edges.filter((e) => e.kind === "changed_file_to_signal")[0]?.from).toBe(path);
  });
});
