/**
 * #2115 Green (canary.13 G1): 影響グラフの組み立てと、選択案の入力 (L6 ci-unit-selection §11.2・§11.3)。
 * 実 tracked file ではなく、組み済みの file 一覧から決定的に組めることを確かめる。
 */
import { describe, expect, it } from "vitest";
import { buildImpactGraph } from "../src/github/ci-impact-graph.ts";
import { deriveUnitSelection, UNITS } from "../src/github/ci-unit-selection.ts";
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

  it("purpose は pull_request だけ pr、unitResults は欠けた単位を missing にする", () => {
    expect(purposeOf("pull_request")).toBe("pr");
    expect(purposeOf("push")).toBe("main-push");
    const results = unitResults('{"harness-check-linux":{"result":"success"}}');
    expect(results.find((r) => r.unit === "harness-check-linux")?.result).toBe("success");
    expect(results.find((r) => r.unit === "harness-check-static")?.result).toBe("missing");
    expect(unitResults("not json").every((r) => r.result === "missing")).toBe(true);
  });
});
