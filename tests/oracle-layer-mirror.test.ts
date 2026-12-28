// Issue #1038 AC2: L6 と L7 の oracle 二重定義の検査。
// 契約: dev/docs/design/harness/L6-function-design/oracle-layer-mirror-gate.md
// oracle: dev/docs/test-design/harness/L7-unit/L7-oracle-layer-mirror-gate-test-design.md (CANDIDATE-U-ODUP-001〜008)
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeOracleLayerMirror,
  collectOracleMirrorDeclarations,
  collectOracleMirrorSites,
  type OracleMirrorDeclaration,
  type OracleMirrorSite,
} from "../src/lint/oracle-layer-mirror.ts";
import { ORACLE_LAYER_MIRROR_BASELINE } from "../src/lint/oracle-layer-mirror-baseline.ts";
import {
  analyzeOracleTestTrace,
  loadOracleTestTraceInput,
  type OracleTraceAuthority,
  oracleTestTraceMessages,
} from "../src/lint/oracle-test-trace.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const ID = "U-ODUPX-001";

function l6(cells: string[], line = 5, id = ID): OracleMirrorSite {
  return { id, path: "docs/design/x.md", line, cells: [id, ...cells] };
}
function l7(target: string, line = 9, id = ID): OracleMirrorDeclaration {
  return { id, path: "docs/test-design/x.md", line, target };
}
function run(
  sites: OracleMirrorSite[],
  declarations: OracleMirrorDeclaration[],
  baseline: string[] = [],
) {
  return analyzeOracleLayerMirror({
    mirrorSites: sites,
    declarations,
    baseline: new Set(baseline),
  });
}

function fixtureRoot(l6Md: string, l7Md: string): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-odup-"));
  mkdirSync(join(root, "docs", "design", "harness", "L6-function-design"), { recursive: true });
  mkdirSync(join(root, "docs", "test-design", "harness"), { recursive: true });
  writeFileSync(join(root, "docs", "design", "harness", "L6-function-design", "x.md"), l6Md);
  writeFileSync(join(root, "docs", "test-design", "harness", "L7-x.md"), l7Md);
  return root;
}
const L7_TABLE =
  "| ID | 対象 | 期待 |\n|---|---|---|\n| `CANDIDATE-U-ODUPX-001` | 対象 A | 期待: 拒否 |\n";

describe("oracle layer mirror gate (#1038 AC2)", () => {
  it("CANDIDATE-U-ODUP-001: 説明が L7 の対象と一致する mirror 行は通り、空白の差も正規化する", () => {
    expect(run([l6(["対象 A"])], [l7("対象 A")]).ok).toBe(true);
    expect(run([l6(["対象   A "])], [l7(" 対象 A")]).ok).toBe(true);
    // 順序や件数に依らない: L7 に複数宣言があっても一致する 1 件があれば通り、無ければ落ちる。
    expect(run([l6(["対象 B"])], [l7("対象 A", 9), l7("対象 B", 20)]).ok).toBe(true);
    expect(run([l6(["対象 C"])], [l7("対象 A", 9), l7("対象 B", 20)]).ok).toBe(false);
  });

  it("CANDIDATE-U-ODUP-002: 参照形 `正本: L7` は通り、大文字小文字の違いは通さない", () => {
    expect(run([l6(["正本: L7"])], [l7("対象 A")]).ok).toBe(true);
    expect(run([l6(["正本: l7"])], [l7("対象 A")]).ok).toBe(false);
  });

  it("CANDIDATE-U-ODUP-003: 二重定義を mirror_text_diverges で拒否し L6/L7 の位置を返す", () => {
    const result = run([l6(["期待: 許可 (拒否しない)"], 7)], [l7("対象 A", 11)]);
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      {
        id: ID,
        kind: "mirror_text_diverges",
        l6: { path: "docs/design/x.md", line: 7 },
        l7: { path: "docs/test-design/x.md", line: 11 },
      },
    ]);
    // 似ている文字列は通さない。L7 側だけを書き換えても違反は残る。
    expect(run([l6(["対象 A。"])], [l7("対象 A")]).ok).toBe(false);
    expect(run([l6(["対象 A"])], [l7("対象 A (改)")]).ok).toBe(false);
    // 第 2 セルが無い行も確かめられないので拒否する。
    expect(run([l6([])], [l7("対象 A")]).ok).toBe(false);
  });

  it("CANDIDATE-U-ODUP-004: baseline は ID の集合で縮小だけを許す", () => {
    const bad = l6(["期待: 許可"]);
    expect(run([bad], [l7("対象 A")], [ID]).ok).toBe(true);
    // (b) 違反が解消した baseline ID は stale。
    const resolved = run([l6(["対象 A"])], [l7("対象 A")], [ID]);
    expect(resolved.ok).toBe(false);
    expect(resolved.staleBaseline).toEqual([ID]);
    // (c) mirror 行が消えた baseline ID も stale。
    expect(run([], [l7("対象 A")], [ID]).staleBaseline).toEqual([ID]);
    // 件数が同じでも ID が入れ替われば、新しい違反と stale の両方を返す。
    const other = "U-ODUPX-002";
    const swapped = run(
      [l6(["期待: 許可"], 5, other)],
      [l7("対象 A"), l7("対象 A", 10, other)],
      [ID],
    );
    expect(swapped.violations.map((v) => v.id)).toEqual([other]);
    expect(swapped.staleBaseline).toEqual([ID]);
  });

  it("CANDIDATE-U-ODUP-005: L7 に宣言が無い mirror 行は本検査で拒否しない", () => {
    expect(run([l6(["期待: 許可"])], []).ok).toBe(true);
    expect(run([l6(["期待: 許可"])], [l7("対象 A", 9, "U-OTHER-001")]).ok).toBe(true);
  });

  it("CANDIDATE-U-ODUP-006: code block・再引用・先頭セルが ID でない行は mirror 行に数えない", () => {
    const l6Md = [
      "# t",
      "",
      "本文の再引用 `CANDIDATE-U-ODUPX-001` は数えない。",
      "",
      "| 項目 | 説明 |",
      "|---|---|",
      "| 先頭が ID でない | CANDIDATE-U-ODUPX-001 を含む |",
      "",
      "```md",
      "| CANDIDATE-U-ODUPX-001 | 期待: 許可 |",
      "```",
      "",
      "| CANDIDATE-U-ODUPX-001 | 対象 A |",
    ].join("\n");
    const root = fixtureRoot(l6Md, L7_TABLE);
    try {
      const sites = collectOracleMirrorSites(root);
      expect(sites.map((s) => [s.id, s.line])).toEqual([["CANDIDATE-U-ODUPX-001", 13]]);
      expect(collectOracleMirrorDeclarations(root).map((d) => [d.id, d.target])).toEqual([
        ["CANDIDATE-U-ODUPX-001", "対象 A"],
      ]);
    } finally {
      removeTestTree(root);
    }
  });

  it("CANDIDATE-U-ODUP-006: 4 backtick の block 内の 3 backtick 行で fence 状態がずれない (閉じは同じ文字で同じ長さ以上)", () => {
    const sitesOf = (l6Md: string): Array<[string, number]> => {
      const root = fixtureRoot(l6Md, L7_TABLE);
      try {
        return collectOracleMirrorSites(root).map((s) => [s.id, s.line]);
      } finally {
        removeTestTree(root);
      }
    };
    // 順方向: 3 backtick 行は閉じ行にならず、後続の表は読まれる (mirror 行として検出される)。
    expect(
      sitesOf(["````md", "```", "````", "", "| CANDIDATE-U-ODUPX-001 | 期待: 許可 |"].join("\n")),
    ).toEqual([["CANDIDATE-U-ODUPX-001", 5]]);
    // 逆方向: block の中の表は読まれない (3 backtick 行で閉じたことにしない)。
    expect(
      sitesOf(
        [
          "````md",
          "```",
          "| CANDIDATE-U-ODUPX-001 | 期待: 許可 |",
          "```",
          "````",
          "",
          "| CANDIDATE-U-ODUPX-001 | 対象 A |",
        ].join("\n"),
      ),
    ).toEqual([["CANDIDATE-U-ODUPX-001", 7]]);
    // 文字が違う閉じ行 (~~~ で ``` を閉じる) は閉じない。
    expect(
      sitesOf(
        [
          "```md",
          "~~~",
          "| CANDIDATE-U-ODUPX-001 | 期待: 許可 |",
          "```",
          "",
          "| CANDIDATE-U-ODUPX-001 | 対象 A |",
        ].join("\n"),
      ),
    ).toEqual([["CANDIDATE-U-ODUPX-001", 6]]);
    // 順方向の判定まで通す: 4 backtick 内の divergent 行を読んだ結果、二重定義として拒否される。
    const l6Md = ["````md", "```", "````", "", "| CANDIDATE-U-ODUPX-001 | 期待: 許可 |"].join("\n");
    const root = fixtureRoot(l6Md, L7_TABLE);
    try {
      const result = run(collectOracleMirrorSites(root), collectOracleMirrorDeclarations(root));
      expect(result.ok).toBe(false);
    } finally {
      removeTestTree(root);
    }
  });

  it("CANDIDATE-U-ODUP-007: 対象が同じでも追加セルに期待結果を持つ行は拒否し、空セルは許す", () => {
    expect(run([l6(["対象 A", "期待: 許可"])], [l7("対象 A")]).ok).toBe(false);
    expect(run([l6(["対象 A", ""])], [l7("対象 A")]).ok).toBe(true);
    expect(run([l6(["対象 A", "   ", ""])], [l7("対象 A")]).ok).toBe(true);
    expect(run([l6(["対象 A", "", "期待"])], [l7("対象 A")]).ok).toBe(false);
  });

  it("CANDIDATE-U-ODUP-008: 参照形でも追加セルに期待結果を持つ行は拒否する", () => {
    expect(run([l6(["正本: L7", "期待: 許可"])], [l7("対象 A")]).ok).toBe(false);
    expect(run([l6(["正本: L7"])], [l7("対象 A")]).ok).toBe(true);
  });

  it("CANDIDATE-U-ODUP-003: 実 collector から oracle-test-trace の入口まで配線され、既存の一意性検査は変わらない", () => {
    const l6Md = "| CANDIDATE-U-ODUPX-001 | 期待: 許可 |\n";
    const root = fixtureRoot(l6Md, L7_TABLE);
    const authority: OracleTraceAuthority = {
      readText: () => ({
        ok: true,
        value: JSON.stringify({ schemaVersion: 2, legacy: [], widened: [], citations: [] }),
      }),
    };
    try {
      const input = loadOracleTestTraceInput(root, { authority });
      const result = analyzeOracleTestTrace(input);
      expect(result.layerMirror.violations.map((v) => v.id)).toEqual(["CANDIDATE-U-ODUPX-001"]);
      expect(result.duplicates).toEqual([]);
      expect(result.ok).toBe(false);
      expect(oracleTestTraceMessages(result).join("\n")).toContain("mirror_text_diverges");
    } finally {
      removeTestTree(root);
    }
  });

  it("初期 baseline は設計が凍結した 27 件の ID 集合である", () => {
    expect(ORACLE_LAYER_MIRROR_BASELINE.size).toBe(27);
    const families = new Map<string, number>();
    for (const id of ORACLE_LAYER_MIRROR_BASELINE) {
      const family = id.replace(/-\d+$/u, "");
      families.set(family, (families.get(family) ?? 0) + 1);
    }
    expect(Object.fromEntries(families)).toEqual({
      "CANDIDATE-U-RVREJ": 10,
      "U-BACKFILL": 5,
      "U-GCONF": 6,
      "U-SCREEN": 6,
    });
  });
});
