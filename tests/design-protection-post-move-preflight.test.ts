import { describe, expect, it } from "vitest";
import {
  IMPLEMENTATION_PATH_PREFIXES,
  PROTECTED_PATH_PREFIXES,
} from "../src/github/design-protection.ts";
import {
  postMoveReadinessRequired,
  samePlacementMoveSources,
} from "../src/placement/post-move-protection-preflight.ts";
import { rowsToMoves } from "../src/restructure/target-placement.ts";
import {
  PRODUCTION_ROW_IDS,
  TARGET_PLACEMENT_ROWS,
  TRANSITIONAL_PLACEMENT_ROWS,
} from "../src/schema/file-placement-table.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";
import {
  evaluateMoveFixture,
  type MoveFixture,
} from "./support/design-protection-restructure-fixture.ts";
import { makeMoveFixture } from "./support/design-protection-restructure-move-fixture.ts";
import { productionPlacementInventory } from "./support/production-placement-inventory.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/** t0 から展開した本番移動元集合と同じ (from, kind) を持つ検証済み pin。 */
const PRODUCTION_PIN = {
  preMove: true,
  productionInventory: true,
  productionMoveTable: true,
} as const;

/**
 * 合成 repo は移動前の tree なので、gate にも移動前の判定 path を渡す。移動後の source では
 * gate の定数が `dev/` 付きに書き換わるため、外して戻す (移動前の source では既定値と同じ。#2868)。
 */
const PRE_MOVE_PATHS = {
  implementation: IMPLEMENTATION_PATH_PREFIXES.map((prefix) => prefix.replace(/^dev\//, "")),
  protected: PROTECTED_PATH_PREFIXES.flatMap((prefix) =>
    dualRootDirs(prefix.replace(/\/$/, "")).map((root) => `${root}/`),
  ),
};

function evaluatePreMove(fixture: MoveFixture) {
  return evaluateMoveFixture(fixture, fixture.head, [], { paths: PRE_MOVE_PATHS });
}

describe("Issue #2339 post-move protection preflight through production gate", () => {
  it("CANDIDATE-U-PLACEGUARD-049(a): missing fixed t0 sources prove a partial pin", () => {
    expect(
      postMoveReadinessRequired({
        moves: [{ from: "docs/design/harness/x.md", to: "design/harness/x.md", kind: "file" }],
        trustedBaseFiles: ["docs/design/harness/x.md"],
        trustedBaseTrees: ["docs/design/harness"],
      }),
    ).toBe(false);
  });

  it("CANDIDATE-U-PLACEGUARD-048: move source identity ignores destination changes", () => {
    const changedTarget = [
      { from: "docs/test-design/a.md", to: "dev/docs/governance/a.md", kind: "file" },
    ];
    expect(
      samePlacementMoveSources(changedTarget, [{ from: "docs/test-design/a.md", kind: "file" }]),
    ).toBe(true);
    expect(
      samePlacementMoveSources(
        [{ from: "docs/test-design/a.md", kind: "file" }],
        [{ from: "docs/test-design/a.md", kind: "dir" }],
      ),
    ).toBe(false);
  });

  it("CANDIDATE-U-PLACEGUARD-048: production t0 expansion selects readiness by source and kind only", () => {
    const inventory = productionPlacementInventory();
    const expansion = rowsToMoves({
      rows: TARGET_PLACEMENT_ROWS,
      transitional: TRANSITIONAL_PLACEMENT_ROWS,
      selectedIds: PRODUCTION_ROW_IDS,
      trackedFiles: inventory.files,
      trackedTrees: inventory.trees,
    });
    expect(expansion.ok).toBe(true);
    if (!expansion.ok) return;
    const aliasesInsideLegacyRoot = expansion.moves.map((move, index) =>
      move.from.startsWith("docs/test-design/")
        ? { ...move, to: `docs/test-design/alias-${index}.md` }
        : move,
    );
    expect(
      postMoveReadinessRequired({
        moves: expansion.moves,
        trustedBaseFiles: inventory.files,
        trustedBaseTrees: inventory.trees,
      }),
    ).toBe(true);
    expect(
      postMoveReadinessRequired({
        moves: aliasesInsideLegacyRoot,
        trustedBaseFiles: inventory.files,
        trustedBaseTrees: inventory.trees,
      }),
    ).toBe(true);
    const partialMoves = aliasesInsideLegacyRoot.filter(
      (_move, index) =>
        index !==
        aliasesInsideLegacyRoot.findIndex((move) => !move.from.startsWith("docs/test-design/")),
    );
    expect(
      postMoveReadinessRequired({
        moves: partialMoves,
        trustedBaseFiles: inventory.files,
        trustedBaseTrees: inventory.trees,
      }),
    ).toBe(false);
  });

  it("CANDIDATE-U-PLACEGUARD-049(b): redundant source rows preserve production identity", () => {
    const source = { from: "docs/test-design/a.md", kind: "file" } as const;
    expect(samePlacementMoveSources([source, source], [source])).toBe(true);
  });

  it("CANDIDATE-U-PLACEGUARD-050(a): a test-design file leaving its root requires readiness", () => {
    expect(
      postMoveReadinessRequired({
        moves: [
          {
            from: "docs/test-design/harness/L7-a.md",
            to: "dev/docs/test-design/harness/L7-a.md",
            kind: "file",
          },
        ],
        trustedBaseFiles: [],
        trustedBaseTrees: [],
      }),
    ).toBe(true);
  });

  it("CANDIDATE-U-PLACEGUARD-050(b): a test-design subtree leaving its root requires readiness", () => {
    expect(
      postMoveReadinessRequired({
        moves: [
          {
            from: "docs/test-design/harness",
            to: "dev/docs/test-design/harness",
            kind: "dir",
          },
        ],
        trustedBaseFiles: [],
        trustedBaseTrees: [],
      }),
    ).toBe(true);
  });

  it("CANDIDATE-U-PLACEGUARD-050(c): an internal test-design rename keeps the legacy gate", async () => {
    const fixture = makeMoveFixture({ preMove: true, postMoveTestDesign: "internal-rename" });
    try {
      const result = await evaluatePreMove(fixture);
      expect(result).toMatchObject({ ok: true, classification: "restructure-move" });
      expect(result.restructure?.reasons).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it.each([
    ["protected design file split", { protectedMove: true }],
    ["implementation file split", { implementationMoveOut: true }],
  ] as const)("CANDIDATE-U-PLACEGUARD-047: legacy partial restructure succeeds for %s", async (_label, options) => {
    const fixture = makeMoveFixture({ preMove: true, ...options });
    try {
      const result = await evaluatePreMove(fixture);
      expect(result).toMatchObject({ ok: true, classification: "restructure-move" });
      expect(result.restructure?.reasons).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it.each([
    ["no old scripts residual", false, true],
    ["an old scripts residual", true, false],
  ] as const)("CANDIDATE-U-PLACEGUARD-050(d): %s after the scripts root move", async (_label, scriptResidual, expectedOk) => {
    const fixture = makeMoveFixture({
      preMove: true,
      moveScriptsDirectory: true,
      postMoveTestDesign: "valid",
      scriptResidual,
    });
    try {
      const result = await evaluatePreMove(fixture);
      expect(result.ok).toBe(expectedOk);
      if (!expectedOk)
        expect(result.restructure?.reasons.map((entry) => entry.code)).toContain(
          "restructure-readiness-old_prefix_populated",
        );
      else expect(result.restructure?.reasons).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("CANDIDATE-U-PLACEGUARD-044: the full production source pin is ready before restructure acceptance", async () => {
    const fixture = makeMoveFixture(PRODUCTION_PIN);
    try {
      const result = await evaluatePreMove(fixture);
      expect(result).toMatchObject({ ok: true, classification: "restructure-move" });
      expect(result.restructure?.reasons).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("CANDIDATE-U-PLACEGUARD-050(a): the gate accepts a partial pin whose test-design file stays under the new root", async () => {
    const fixture = makeMoveFixture({ preMove: true, postMoveTestDesign: "valid" });
    try {
      const result = await evaluatePreMove(fixture);
      expect(result).toMatchObject({ ok: true, classification: "restructure-move" });
      expect(result.restructure?.reasons).toEqual([]);
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it("CANDIDATE-U-PLACEGUARD-045(a): one production destination moved to another root fails with prefix_split detail", async () => {
    const fixture = makeMoveFixture({ ...PRODUCTION_PIN, postMoveTestDesign: "wrong-root" });
    try {
      const result = await evaluatePreMove(fixture);
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons).toContainEqual({
        code: "restructure-readiness-failed",
        path: `${dualRootDirs("docs/test-design")[0]}/`,
        detail: "prefix_split",
      });
    } finally {
      removeTestTree(fixture.root);
    }
  });

  it.each([
    ["(b)", "extra-target", "restructure-readiness-protected_file_membership_mismatch"],
    ["(c)", "old-extra", "restructure-readiness-old_prefix_populated"],
    ["(d)", "missing-trn", "restructure-readiness-old_prefix_transitional_mismatch"],
  ] as const)("CANDIDATE-U-PLACEGUARD-045%s: the production source pin fail-closes readiness mutation %s", async (_case, mutation, reason) => {
    const fixture = makeMoveFixture({ ...PRODUCTION_PIN, postMoveTestDesign: mutation });
    try {
      const result = await evaluatePreMove(fixture);
      expect(result.ok).toBe(false);
      expect(result.restructure?.reasons.map((entry) => entry.code)).toContain(reason);
    } finally {
      removeTestTree(fixture.root);
    }
  });
});
