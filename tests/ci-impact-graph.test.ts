/**
 * #2115 Green (canary.13 G1): 影響グラフの組み立てと、選択案の入力 (L6 ci-unit-selection §11.2・§11.3)。
 * 実 tracked file ではなく、組み済みの file 一覧から決定的に組めることを確かめる。
 */
import { describe, expect, it } from "vitest";
import { buildImpactGraph } from "../src/github/ci-impact-graph.ts";
import {
  deriveUnitSelection,
  type ImpactGraph,
  UNITS,
} from "../src/github/ci-unit-selection.ts";
import { purposeOf, unitResults } from "../src/github/ci-unit-selection-run.ts";

const FILES: Record<string, string> = {
  "src/a.ts": 'import { b } from "./b.ts";\nexport const a = b;',
  "src/b.ts": "export const b = 1;",
  "src/orphan.ts": "export const orphan = 1;",
  "src/broken.ts": 'import { x } from "./missing.ts";',
  "tests/a.test.ts": 'import { a } from "../src/a.ts";\nit("a", () => { expect(a).toBe(1); });',
  "tests/dyn.test.ts": 'import { readdirSync } from "node:fs";\nreaddirSync("docs");',
  "docs/test-design/harness/L12-x.md": "AT-001 と AT-002 を宣言する",
  "docs/archive/note.md": "memo",
};
const graph = () =>
  buildImpactGraph({
    tracked: Object.keys(FILES),
    read: (path) => FILES[path] ?? null,
    headTree: "tree-1",
  });
const derive = (changedFiles: string[], g = graph(), tree = "tree-1") =>
  deriveUnitSelection({
    changedFiles,
    head_tree: tree,
    graph: g,
    purpose: "pr",
    equivalence: null,
    enabled: false,
  });

describe("canary.13 G1: 影響グラフ (L6 ci-unit-selection §11.2・§11.3)", () => {
  it("import の推移を test の reads にし、解釈できない import を持つ file を unreadable にする", () => {
    const g = graph();
    expect(g.built_from).toBe("tree-1");
    expect(g.tests.find((t) => t.path === "tests/a.test.ts")?.reads).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(g.unreadable).toEqual(["src/broken.ts"]);
    expect(g.ats.map((a) => a.id)).toEqual(["AT-001", "AT-002"]);
  });

  it("動的に読む test は tracked file の全部を読むものとして扱う", () => {
    const dyn = graph().tests.find((t) => t.path === "tests/dyn.test.ts");
    expect(dyn?.reads).toContain("src/orphan.ts");
  });

  it("グラフに対応の無い path・unreadable の path は全 6 単位、読まれない文書だけの変更はどの単位の test も読まない案になる", () => {
    expect(derive(["src/broken.ts"]).proposed_units).toEqual([...UNITS]);
    expect(derive(["unknown/file.txt"]).proposed_units).toEqual([...UNITS]);
    // 読まれない文書だけの変更は、どの test も影響を受けない (shadow mode なので、実行する単位は全 6 つのまま)
    const quiet = buildImpactGraph({
      tracked: Object.keys(FILES).filter((p) => p !== "tests/dyn.test.ts"),
      read: (path) => FILES[path] ?? null,
      headTree: "tree-1",
    });
    expect(derive(["docs/archive/note.md"], quiet).proposed_units).toEqual([]);
    expect(derive(["docs/archive/note.md"], quiet).applied_units).toEqual([...UNITS]);
    // 動的に読む test があると、文書も読まれるものとして扱う (fail-close)
    expect(derive(["docs/archive/note.md"]).proposed_units).not.toEqual([]);
  });

  it("別 HEAD の tree で作ったグラフは tree_mismatch になり、全 6 単位にする", () => {
    const out = derive(["src/b.ts"], graph(), "tree-2");
    expect(out.graph_status).toBe("tree_mismatch");
    expect(out.proposed_units).toEqual([...UNITS]);
  });

  it("moved tests と L12 acceptance docs を読み、隣接する dev path は対象にしない", () => {
    const files: Record<string, string> = {
      "dev/tests/moved.test.ts":
        'import { a } from "../../src/a.ts";\nconst placed = "dev/scripts/moved.ts";\nconst nearby = "dev/scriptsExtra/not-script.ts";',
      "dev/scripts/moved.ts": "export const moved = true;",
      "dev/scriptsExtra/not-script.ts": "export const ignored = true;",
      "dev/testsExtra/not-a-test.test.ts": "export const x = 1;",
      "tests/.test.ts": "export const ignored = true;",
      "dev/tests/.test.ts": "export const ignored = true;",
      "dev/docs/test-design/harness/L12-acceptance/L12-moved.md": "AT-MOVED-001",
      "dev/docs/test-design/harness/L11-not-acceptance.md": "AT-IGNORED-001",
    };
    const moved = buildImpactGraph({
      tracked: [...Object.keys(FILES), ...Object.keys(files)],
      read: (path) => files[path] ?? FILES[path] ?? null,
      headTree: "tree-moved",
    });

    expect(moved.tests.map((test) => test.path)).toContain("dev/tests/moved.test.ts");
    expect(moved.tests.find((test) => test.path === "dev/tests/moved.test.ts")?.reads).toContain(
      "dev/scripts/moved.ts",
    );
    expect(
      moved.tests.find((test) => test.path === "dev/tests/moved.test.ts")?.reads,
    ).not.toContain("dev/scriptsExtra/not-script.ts");
    expect(moved.tests.map((test) => test.path)).not.toContain("dev/testsExtra/not-a-test.test.ts");
    expect(moved.tests.map((test) => test.path)).not.toContain("tests/.test.ts");
    expect(moved.tests.map((test) => test.path)).not.toContain("dev/tests/.test.ts");
    expect(moved.ats.map((at) => at.id)).toContain("AT-MOVED-001");
    expect(moved.ats.map((at) => at.id)).not.toContain("AT-IGNORED-001");
  });

  it("forces all units for infrastructure paths in old and moved roots even when declared", () => {
    const forcedPaths = [
      "scripts/check.ts",
      "dev/scripts/check.ts",
      "tests/fixtures/ci/check.json",
      "dev/tests/fixtures/ci/check.json",
      "vitest.config.ts",
      "dev/vitest.config.ts",
    ];
    const nearbyPaths = [
      "dev/scriptsExtra/check.ts",
      "dev/tests/fixtures/cis/check.json",
      "dev/vitest.config.tsx",
    ];
    const declared: ImpactGraph = {
      built_from: "tree-forced",
      tests: [
        {
          path: "tests/declared.test.ts",
          units: ["harness-check-pr-discipline"],
          reads: [...forcedPaths, ...nearbyPaths],
        },
      ],
      ats: [],
      unreadable: [],
      unread_doc_prefixes: [],
    };

    for (const path of forcedPaths) {
      expect(derive([path], declared, "tree-forced").proposed_units, path).toEqual([...UNITS]);
    }

    for (const path of nearbyPaths) {
      expect(derive([path], declared, "tree-forced").proposed_units, path).toEqual([
        "harness-check-pr-discipline",
      ]);
    }
  });

  it("purpose は pull_request だけ pr、unitResults は欠けた単位を missing にする", () => {
    expect(purposeOf("pull_request")).toBe("pr");
    expect(purposeOf("push")).toBe("main-push");
    const results = unitResults('{"harness-check-linux":{"result":"success"}}');
    expect(results.find((r) => r.unit === "harness-check-linux")?.result).toBe("success");
    expect(results.find((r) => r.unit === "harness-check-static")?.result).toBe("missing");
    expect(unitResults("not json").every((r) => r.result === "missing")).toBe(true);
  });
});
