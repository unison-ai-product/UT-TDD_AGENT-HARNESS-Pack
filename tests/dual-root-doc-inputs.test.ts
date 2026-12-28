import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRelationGraphSourceSet } from "../src/graph/loader.ts";
import {
  analyzeRelationImpact,
  collectRelationGraphProjection,
} from "../src/lint/relation-graph.ts";
import { rowsToMoves } from "../src/restructure/target-placement.ts";
import {
  PRODUCTION_ROW_IDS,
  TARGET_PLACEMENT_ROWS,
  TRANSITIONAL_PLACEMENT_ROWS,
} from "../src/schema/file-placement.ts";
import { placedDocId, unionDualRootDocs } from "../src/shared/dual-root-docs.ts";
import { logicalName } from "../src/shared/logical-scan.ts";
import { canonicalDocInputs } from "../src/state-db/canonical-doc-inputs.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// #2237 の移動前 (pre-move dual-root): 旧配置と新配置 (dev/docs) の和集合を文書 ID で列挙する。

const MIGRATION_LEFTOVER = "docs/governance/candidates/v4-roadmap/migration/notes.md";

/** 移動前の配置 (旧 root だけ)。 */
const BEFORE: Record<string, string> = {
  "docs/governance/README.md": "# Governance\n",
  [MIGRATION_LEFTOVER]: "# Migration notes\n",
  "docs/design/harness/L1-requirements/functional-requirements.md": "# FR\n",
  "docs/design/harness/L6-function-design/widget.md": "# Widget\n",
  "docs/adr/ADR-001-x.md": "# ADR\n",
  "docs/test-design/harness/L7-widget-test-design.md": "# L7 widget\n",
  "docs/test-design/harness/L8-flow-test-design.md": "# L8 flow\n",
  "docs/test-design/harness/proposal-document-coverage-routing.md": "# routing\n",
};

/** 移動後の配置。governance の migration/ と test-design の経過措置は旧 root に残る。 */
const AFTER: Record<string, string> = {
  "dev/docs/governance/README.md": BEFORE["docs/governance/README.md"] ?? "",
  [MIGRATION_LEFTOVER]: BEFORE[MIGRATION_LEFTOVER] ?? "",
  "dev/docs/design/harness/L1-requirements/functional-requirements.md": "# FR\n",
  "dev/docs/design/harness/L6-function-design/widget.md": "# Widget\n",
  "docs/adr/ADR-001-x.md": "# ADR\n",
  "dev/docs/test-design/harness/L7-unit/L7-widget-test-design.md": "# L7 widget\n",
  "dev/docs/test-design/harness/L9-integration/L9-flow-test-design.md": "# L8 flow\n",
  "docs/test-design/harness/proposal-document-coverage-routing.md": "# routing\n",
};

function writeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-dualroot-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body, "utf8");
  }
  return root;
}

function withTree<T>(files: Record<string, string>, run: (root: string) => T): T {
  const root = writeTree(files);
  try {
    return run(root);
  } finally {
    removeTestTree(root);
  }
}

const inputIds = (root: string): string[] =>
  canonicalDocInputs(root)
    .map((doc) => `${doc.family}:${placedDocId(doc.path)}`)
    .sort();

function graphIds(root: string): { governance: string[]; testDesign: string[] } {
  const set = loadRelationGraphSourceSet(root);
  const governance = (set.designDocs ?? [])
    .map((d) => placedDocId(d.path))
    .filter((id) => id.includes("docs/governance/"))
    .sort();
  const testDesign = (set.testDesignDocs ?? []).map((d) => placedDocId(d.path)).sort();
  return { governance, testDesign };
}

describe("projection writer canonicalDocInputs: dual-root", () => {
  it("移動の前後で文書 ID と family の集合が一致する", () => {
    const before = withTree(BEFORE, inputIds);
    const after = withTree(AFTER, inputIds);
    expect(before).toHaveLength(Object.keys(BEFORE).length);
    expect(after).toEqual(before);
  });

  it("旧 root に残る文書 (migration/ と経過措置) を落とさない (新 root 優先だけの mutation を殺す)", () => {
    const paths = withTree(AFTER, (root) => canonicalDocInputs(root).map((doc) => doc.path));
    expect(paths).toContain(MIGRATION_LEFTOVER);
    expect(paths).toContain("docs/test-design/harness/proposal-document-coverage-routing.md");
  });

  it("新 root に移った文書を読む (旧 root だけの mutation を殺す)", () => {
    const paths = withTree(AFTER, (root) => canonicalDocInputs(root).map((doc) => doc.path));
    expect(paths).toContain("dev/docs/governance/README.md");
    expect(paths).toContain("dev/docs/test-design/harness/L9-integration/L9-flow-test-design.md");
  });

  it("L1 は design より先に requirements として数え、二重に数えない", () => {
    for (const files of [BEFORE, AFTER]) {
      const l1 = withTree(files, (root) =>
        canonicalDocInputs(root).filter((doc) => doc.path.includes("L1-requirements/")),
      );
      expect(l1.map((doc) => doc.family)).toEqual(["requirements"]);
    }
  });
});

describe("relation graph loader: governance と test-design の dual-root 列挙", () => {
  it("移動の前後で governance と test-design の文書 ID 集合が一致する", () => {
    const before = withTree(BEFORE, graphIds);
    const after = withTree(AFTER, graphIds);
    expect(before.governance).toContain(placedDocId(MIGRATION_LEFTOVER));
    expect(before.testDesign).toHaveLength(3);
    expect(after).toEqual(before);
  });

  it("新 root 優先だけでも旧 root だけでもない (両方の実ファイルが node になる)", () => {
    const set = withTree(AFTER, (root) => loadRelationGraphSourceSet(root));
    const paths = [...(set.designDocs ?? []), ...(set.testDesignDocs ?? [])].map((d) => d.path);
    expect(paths).toContain(MIGRATION_LEFTOVER);
    expect(paths).toContain("docs/test-design/harness/proposal-document-coverage-routing.md");
    expect(paths).toContain("dev/docs/governance/README.md");
    expect(paths).toContain("dev/docs/test-design/harness/L7-unit/L7-widget-test-design.md");
  });
});

describe("relation graph loader: design⇔test-design pair は配置にかかわらず接続される", () => {
  const OLD_DESIGN = "docs/design/harness/L6-function-design/widget.md";
  const NEW_DESIGN = "dev/docs/design/harness/L6-function-design/widget.md";
  const OLD_L7 = "docs/test-design/harness/L7-widget-test-design.md";
  const NEW_L7 = "dev/docs/test-design/harness/L7-unit/L7-widget-test-design.md";
  const design = (pair: string): string =>
    ["---", "layer: L6", "status: confirmed", `pair_artifact: ${pair}`, "---", "", "body", ""].join(
      "\n",
    );
  const l7 = ["---", "layer: L7", "status: confirmed", "---", "", "body", ""].join("\n");

  it.each([
    ["旧配置のみ", OLD_DESIGN, OLD_L7, OLD_L7],
    ["新配置のみ", NEW_DESIGN, NEW_L7, NEW_L7],
    ["L7 だけ移動 (pair は旧 path のまま)", OLD_DESIGN, NEW_L7, OLD_L7],
    ["design だけ移動 (pair は旧 path のまま)", NEW_DESIGN, OLD_L7, OLD_L7],
  ])("%s", (_label, designPath, l7Path, pairRef) => {
    withTree({ [designPath]: design(pairRef), [l7Path]: l7 }, (root) => {
      const projection = collectRelationGraphProjection(loadRelationGraphSourceSet(root));
      const pairEdges = projection.edges.filter((e) => e.kind === "pairs");
      expect(pairEdges).toEqual([
        expect.objectContaining({
          from: `design:${designPath}`,
          to: `test-design:${l7Path}`,
        }),
      ]);
      const impact = analyzeRelationImpact({ changedPaths: [l7Path], projection });
      expect(impact.findings.filter((f) => f.code === "stale-edge")).toEqual([]);
      expect(impact.ok).toBe(true);
      expect(impact.actions).toContainEqual(
        expect.objectContaining({ kind: "update-paired-artifact", nodeId: `design:${designPath}` }),
      );
    });
  });
});

describe("unionDualRootDocs: 両 root の重複", () => {
  const both = {
    "docs/governance/README.md": "# Governance\n",
    "dev/docs/governance/README.md": "# Governance\n",
  };

  it("同じ内容の重複は 1 件にまとめる", () => {
    const paths = withTree(both, (root) => canonicalDocInputs(root).map((doc) => doc.path));
    expect(paths).toEqual(["docs/governance/README.md"]);
  });

  it("内容が食い違う重複はどちらも黙って採用せず例外で止める (fail-closed)", () => {
    const conflicting = { ...both, "dev/docs/governance/README.md": "# Changed\n" };
    withTree(conflicting, (root) => {
      expect(() => canonicalDocInputs(root)).toThrow(/dual_root_doc_conflict/);
      expect(() => loadRelationGraphSourceSet(root)).toThrow(/dual_root_doc_conflict/);
    });
  });

  it("root が無い (ENOENT) 以外の読み取り例外は握りつぶさず伝搬する (root を file として置く)", () => {
    const broken = { "docs/governance/README.md": "# Governance\n", "dev/docs/governance": "x" };
    withTree(broken, (root) => {
      expect(() => canonicalDocInputs(root)).toThrow(/ENOTDIR/);
      expect(() => loadRelationGraphSourceSet(root)).toThrow(/ENOTDIR/);
    });
  });

  it("同じ path の再出現 (L1 を requirements と design の両方で拾う) は衝突にしない", () => {
    const docs = [{ path: "docs/a.md" }, { path: "docs/a.md" }];
    expect(unionDualRootDocs("/unused", docs, () => "x")).toEqual([{ path: "docs/a.md" }]);
  });
});

describe("実 repo の入力: 本番の移動表で模擬移動しても文書 ID と family が全件一致する", () => {
  it("canonicalDocInputs の全件が移動後も同じ ID・family で列挙される", () => {
    const repo = process.cwd();
    const actual = execFileSync("git", ["ls-files"], { cwd: repo, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    // 移動後の checkout でも同じ模擬移動ができるように、移動表へは移動前の名前を渡す。
    const pathRows = TARGET_PLACEMENT_ROWS.flatMap((row) =>
      row.form === "path" && row.source ? [{ source: row.source, target: row.target }] : [],
    ).sort((a, b) => b.target.length - a.target.length);
    const restore = (path: string): string => {
      const named = logicalName(path);
      if (named !== path) return named;
      const row = pathRows.find((r) =>
        r.target.endsWith("/") ? path.startsWith(r.target) : path === r.target,
      );
      return row ? `${row.source}${path.slice(row.target.length)}` : path;
    };
    // product/ の雛形は 2 つの移動元が合流していて元の名前に戻せない。正本の文書ではないので模擬移動に渡さない。
    const tracked = actual.map(restore).filter((path) => !path.startsWith("product/"));
    const trees = new Set<string>();
    for (const file of tracked) {
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i++) trees.add(parts.slice(0, i).join("/"));
    }
    const plan = rowsToMoves({
      rows: TARGET_PLACEMENT_ROWS,
      transitional: TRANSITIONAL_PLACEMENT_ROWS,
      selectedIds: PRODUCTION_ROW_IDS,
      trackedFiles: tracked,
      trackedTrees: [...trees],
    });
    if (!plan.ok) throw new Error(`move table: ${plan.code}`);
    const moved = (path: string): string => {
      for (const m of plan.moves) {
        if (m.kind === "file" && m.from === path) return m.to;
        if (m.kind === "dir" && path.startsWith(`${m.from}/`))
          return `${m.to}${path.slice(m.from.length)}`;
      }
      return path;
    };
    const trackedSet = new Set(actual);
    const before = canonicalDocInputs(repo).filter((doc) => trackedSet.has(doc.path));
    const files: Record<string, string> = {};
    for (const doc of before) {
      // 文書 ID は本番の移動表の移動先と一致する。
      const target = moved(restore(doc.path));
      expect(placedDocId(doc.path)).toBe(target);
      files[target] = readFileSync(join(repo, doc.path), "utf8");
    }
    const expected = before.map((doc) => `${doc.family}:${placedDocId(doc.path)}`).sort();
    const after = withTree(files, inputIds);
    expect(after).toHaveLength(before.length);
    expect(after).toEqual(expected);
  });
});
