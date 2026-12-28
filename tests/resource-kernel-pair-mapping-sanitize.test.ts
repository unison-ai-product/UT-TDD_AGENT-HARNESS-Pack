import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reduceMarkdownCellMarkup } from "../src/lint/markdown-cell-markup.ts";
import {
  analyzeResourceKernelPairMapping,
  parseContractMappingRows,
  parseFreezeAttributeRows,
  parseLaneDeclarations,
  parseRealRunnerTotal,
} from "../src/lint/resource-kernel-pair-mapping.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

// CodeQL js/incomplete-multi-character-sanitization (#2527) の回帰 fence。
// isBlankMarkdownCell が、除去結果が新たに作る comment/tag や comment 内の `>` を取り違えないことを固定する。
const L8_DOC = "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md";
const L5_DOC = "dev/docs/design/harness/L5-detailed-design/resource-kernel-wire-custody.md";

function loadRepoRows() {
  const root = headSnapshotRoot();
  const l8 = readFileSync(join(root, L8_DOC), "utf8");
  return {
    freezeRows: parseFreezeAttributeRows(l8),
    mappingRows: parseContractMappingRows(readFileSync(join(root, L5_DOC), "utf8")),
    laneDeclarations: parseLaneDeclarations(l8),
    declaredRealRunnerTotal: parseRealRunnerTotal(l8),
  };
}

function emptyAttributeRows(fixture: string): string[] {
  const repo = loadRepoRows();
  return analyzeResourceKernelPairMapping({
    ...repo,
    freezeRows: repo.freezeRows.map((row, i) => (i === 0 ? { ...row, fixture } : row)),
  }).rowsWithEmptyAttribute;
}

describe("Resource Kernel pair mapping: isBlankMarkdownCell の多段除去 (#2527)", () => {
  it("U-RGKPAIR-012: 除去結果が新たな comment/tag を作る入力も空欄として扱う", () => {
    for (const nested of ["<!<!---->--x-->", "<scr<!---->ipt>", "<<br>b>", "<!--<!---->-->"]) {
      expect(emptyAttributeRows(nested)).toEqual(["IT-RGK-PHYS-001"]);
    }
  });

  it("U-RGKPAIR-012: 入れ子・重なり・`<` のみの入力は保守側 (空欄) に倒れる", () => {
    for (const odd of ["<!<!---->--", "<<br>br>", "<", ">", "<<>>"]) {
      expect(emptyAttributeRows(odd)).toEqual(["IT-RGK-PHYS-001"]);
    }
  });

  it("U-RGKPAIR-012: 通常の可視テキストは空欄にしない", () => {
    expect(emptyAttributeRows("fixture text")).toEqual([]);
    expect(emptyAttributeRows("a < b")).toEqual([]);
    // `<scr<script>` は 1 つの tag として除去され、後ろの `ipt>` は可視文字として残る (従来挙動のまま)。
    expect(emptyAttributeRows("<scr<script>ipt>")).toEqual([]);
  });

  it("U-RGKPAIR-012: comment/tag の外に可視文字があれば入れ子の除去後も空欄にしない", () => {
    expect(emptyAttributeRows("<!<!---->--x-->visible")).toEqual([]);
  });

  it("U-RGKPAIR-012: 閉じ無し comment は残り、中身が可視文字として扱われる", () => {
    expect(emptyAttributeRows("<!--x")).toEqual([]);
    expect(emptyAttributeRows("<!-->x")).toEqual([]);
  });

  it("U-RGKPAIR-012: `<<!--` 始まりの comment と重なった comment は畳まれる", () => {
    expect(emptyAttributeRows("<<!---->>")).toEqual(["IT-RGK-PHYS-001"]);
    expect(emptyAttributeRows("<!--a<!--b-->")).toEqual(["IT-RGK-PHYS-001"]);
    expect(emptyAttributeRows("<<!--x-->b>")).toEqual(["IT-RGK-PHYS-001"]);
  });

  it("CANDIDATE-U-RGKPAIR-012-COMMENT-GT: comment 内の `>` は comment を終わらせない", () => {
    expect(emptyAttributeRows("<!-- a > hidden -->")).toEqual(["IT-RGK-PHYS-001"]);
    expect(emptyAttributeRows("<!--<a>x-->")).toEqual(["IT-RGK-PHYS-001"]);
    expect(emptyAttributeRows("<!-- a > hidden -->shown")).toEqual([]);
  });

  it("CANDIDATE-U-RGKPAIR-012-COMMENT-GT: 閉じ無し comment は従来どおり一般 tag として畳み、後ろの可視文字を残す", () => {
    expect(emptyAttributeRows("<!-- a > b")).toEqual([]);
    expect(emptyAttributeRows("<!-- a >")).toEqual(["IT-RGK-PHYS-001"]);
  });

  it("CANDIDATE-U-RGKPAIR-012-COMMENT-GT: 単独の `<` `>` は除去され、残りだけで空欄判定する", () => {
    expect(emptyAttributeRows("> <")).toEqual(["IT-RGK-PHYS-001"]);
    expect(emptyAttributeRows("<<>>x")).toEqual([]);
  });

  it("CANDIDATE-U-RGKPAIR-012-COMMENT-GT: reducer の戻り値は `<` `>` を含まない (単独の `<` `>` 除去を固定)", () => {
    expect(reduceMarkdownCellMarkup("a < b")).toBe("a  b");
    expect(reduceMarkdownCellMarkup("a > b")).toBe("a  b");
    expect(reduceMarkdownCellMarkup("<!-- a > hidden -->")).toBe("");
    expect(reduceMarkdownCellMarkup("<!-- a > b")).toBe(" b");
  });

  it("U-RGKPAIR-012: 引用符内の `>` を含む tag は 1 つの tag として畳まれる", () => {
    expect(emptyAttributeRows('<a title=">">')).toEqual(["IT-RGK-PHYS-001"]);
    expect(emptyAttributeRows('<a title=">">text')).toEqual([]);
  });
});
