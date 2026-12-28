/* oracle: dev/docs/test-design/harness/L7-unit/L7-design-protection-diff-gate-test-design.md §6.5 (CANDIDATE-U-DPROT-077〜085) */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  executedLayerRenumbers,
  matchesRenumberedEntry,
} from "../src/github/design-protection-restructure-move.ts";
import {
  editFile,
  makeRenumberFixture,
  RENUMBER_MOVES,
  RENUMBER_PATHS,
  type RenumberFixture,
  type RenumberTree,
  setLayer,
  testDesign,
} from "./support/design-protection-renumber-fixture.ts";
import { evaluateMoveFixture } from "./support/design-protection-restructure-fixture.ts";
import { gitTextRaw as git } from "./support/git.ts";

const { a, b, c, template } = RENUMBER_PATHS;
const mismatch = (path: string) => ({ code: "restructure-protected-mismatch", path });
const objects = (root: string) =>
  git(root, "count-objects", "-v")
    .split("\n")
    .filter((line) => /^(count|in-pack):/.test(line));

describe("実施層の振り直し (Issue #2868)", () => {
  let shared: RenumberFixture;
  beforeAll(() => {
    shared = makeRenumberFixture();
  });
  afterAll(() => shared?.remove());

  const reasonsFor = async (mutate: (tree: RenumberTree) => void) => {
    const result = await evaluateMoveFixture(shared.move, shared.head(mutate));
    expect(result.ok).toBe(false);
    return result.restructure?.reasons;
  };

  it.each([
    ["LF", {}, false],
    ["CRLF", { lineEnding: "\r\n" as const }, false],
    ["TE の blob が repository に無い", {}, true],
  ])("CANDIDATE-U-DPROT-077: 振り直した head は PASS し TE の oid を変えない (%s)", async (_label, source, drop) => {
    const fixture = makeRenumberFixture(source);
    try {
      const head = fixture.head();
      if (drop) fixture.dropExpectedBlob(a.to);
      const before = objects(fixture.move.root);
      const result = await evaluateMoveFixture(fixture.move, head);
      expect(result.restructure?.reasons).toEqual([]);
      expect(result).toMatchObject({ ok: true, classification: "restructure-move" });
      expect(result.restructure?.expectedTree).toBe(fixture.move.expectedTree);
      expect(objects(fixture.move.root)).toEqual(before);
    } finally {
      fixture.remove();
    }
  });

  it.each(["L10", "L7", "L09"])("CANDIDATE-U-DPROT-078: 計算と違う値 %s を拒む", async (value) => {
    expect(await reasonsFor((tree) => setLayer(tree, a.to, "L9", value))).toEqual([mismatch(a.to)]);
  });

  const edits: [string, (content: string) => string][] = [
    ["status", (text) => text.replace("status: confirmed", "status: draft")],
    ["本文の 1 byte", (text) => text.replace("self:", "Self:")],
    [
      "本文の同じ文字列",
      (text) => text.replace("\nexecuted_at_layer: L8\n", "\nexecuted_at_layer: L9\n"),
    ],
    ["改行コード", (text) => text.replaceAll("\n", "\r\n")],
    ["末尾の改行", (text) => text.replace(/\n$/, "")],
    ["値の行の空白", (text) => text.replace("executed_at_layer: L9", "executed_at_layer: L9 ")],
    [
      "値の行のコメント",
      (text) => text.replace("executed_at_layer: L9", "executed_at_layer: L9 # x"),
    ],
  ];
  it.each(edits)("CANDIDATE-U-DPROT-079: 値が正しくても %s の変更を拒む", async (_label, edit) => {
    expect(await reasonsFor((tree) => editFile(tree, a.to, edit))).toEqual([mismatch(a.to)]);
  });

  it("CANDIDATE-U-DPROT-079: 値が正しくても mode の変更を拒む", async () => {
    const reasons = await reasonsFor((tree) => {
      const entry = tree.get(a.to);
      if (entry) tree.set(a.to, { ...entry, mode: "100755" });
    });
    expect(reasons).toEqual([mismatch(a.to)]);
  });

  const valid = testDesign("L8", a.from);
  const line = "executed_at_layer: L8\n";
  const sources: [string, string][] = [
    ["frontmatter なし", `no frontmatter\n${line}`],
    ["key なし", valid.replace(line, "")],
    ["key の重複", valid.replace(line, `${line}${line}`)],
    ["値が移動元の層でない", valid.replace(line, "executed_at_layer: L7\n")],
    ["引用符つき", valid.replace(line, 'executed_at_layer: "L8"\n')],
    ["閉じる区切りなし", valid.replace("confirmed\n---\n", "confirmed\n")],
    ["空の frontmatter の後ろの本文", `---\n---\n${line}---\n`],
    ["空の frontmatter の後ろの本文 (CRLF)", `---\n---\n${line}---\n`.replaceAll("\n", "\r\n")],
    ["単独の CR の後ろ", valid.replace(line, `abc\r${line}`)],
    ["単独の CR で隠した重複", valid.replace(line, `abc\rexecuted_at_layer: L7\n${line}`)],
    ["値の行末の余分な CR", valid.replace(line, "executed_at_layer: L8\r\r\n")],
    ["空白つきの区切りの後ろ", valid.replace(line, `--- \n${line}`)],
    ["長い区切りの後ろ", valid.replace(line, `----\n${line}`)],
    ["U+2028 の後ろ", valid.replace(line, `abc\u2028${line}`)],
    ["先頭の BOM", `\uFEFF${valid}`],
  ];
  it.each(
    sources,
  )("CANDIDATE-U-DPROT-080: 期待 entry が無い file はどう直しても拒む (%s)", async (_label, source) => {
    const fixture = makeRenumberFixture({ a: source });
    try {
      const untouched = testDesignMoved(source);
      const valueOnly = untouched.replace("executed_at_layer: L8", "executed_at_layer: L9");
      const repairs = [untouched, valueOnly, testDesign("L9", a.to)];
      for (const content of repairs) {
        const head = fixture.head((tree) => tree.set(a.to, { mode: "100644", content }));
        const result = await evaluateMoveFixture(fixture.move, head);
        expect(result.ok).toBe(false);
        expect(result.restructure?.reasons).toEqual([mismatch(a.to)]);
      }
    } finally {
      fixture.remove();
    }
  });

  it("CANDIDATE-U-DPROT-081: 層番号が変わらない file の値の変更を拒む", async () => {
    expect(await reasonsFor((tree) => setLayer(tree, c.to, "L7", "L8"))).toEqual([mismatch(c.to)]);
  });

  it("CANDIDATE-U-DPROT-082: 振り直しの不足を全件拒む", async () => {
    const restoreB = (tree: RenumberTree) => setLayer(tree, b.to, "L10", "L9");
    expect(await reasonsFor(restoreB)).toEqual([mismatch(b.to)]);
    const both = await reasonsFor((tree) => {
      restoreB(tree);
      setLayer(tree, a.to, "L9", "L8");
    });
    expect(both).toHaveLength(2);
    expect(both).toEqual(expect.arrayContaining([mismatch(a.to), mismatch(b.to)]));
  });

  it("CANDIDATE-U-DPROT-083: 対象の削除と symlink を拒む", async () => {
    expect(await reasonsFor((tree) => tree.delete(a.to))).toEqual([mismatch(a.to)]);
    const symlink = await reasonsFor((tree) => {
      const entry = tree.get(a.to);
      if (entry) tree.set(a.to, { ...entry, mode: "120000" });
    });
    expect(symlink).toEqual([mismatch(a.to)]);
  });

  it("CANDIDATE-U-DPROT-084: 戻した bytes の oid を TE と比べる", () => {
    const bytes = Buffer.from(testDesign("L9", a.to));
    const before = Buffer.from(testDesign("L8", a.to));
    const oid = createHash("sha1").update(`blob ${before.length}\0`).update(before).digest("hex");
    const entry = (value: string) => ({
      mode: "100644",
      type: "blob",
      oid: value,
      path: a.to,
      pathBytes: Buffer.from(a.to),
    });
    const match = (expected: string) =>
      matchesRenumberedEntry({
        bytes,
        head: entry("0".repeat(40)),
        expected: entry(expected),
        layers: { from: "L8", to: "L9" },
      });
    expect(match(oid)).toBe(true);
    expect(match(`${oid.slice(0, -1)}${oid.endsWith("0") ? "1" : "0"}`)).toBe(false);
  });

  it("CANDIDATE-U-DPROT-085: 保護の範囲の外と、pin の無い PR と、通常の実装 PR へ広げない", async () => {
    expect(await reasonsFor((tree) => setLayer(tree, template.to, "L8", "L9"))).toEqual([
      { code: "restructure-outside-mismatch", path: template.to },
    ]);

    const unpinned = await evaluateMoveFixture(shared.move, shared.head(), [], { pin: null });
    expect(unpinned.ok).toBe(false);
    expect(unpinned.violations.length).toBeGreaterThan(0);
    expect(unpinned.restructure).toEqual({ evaluated: false, reasons: [] });

    const ordinary = await evaluateMoveFixture(
      shared.move,
      shared.ordinaryHead((tree) => {
        setLayer(tree, a.from, "L8", "L9");
        editFile(tree, "src/a.ts", (text) => `${text}export const changed = true;\n`);
      }),
    );
    expect(ordinary).toMatchObject({ ok: false, classification: "implementation" });
    expect(ordinary.violations).toContainEqual(
      expect.objectContaining({ code: "protected-modified", path: a.from }),
    );
  });

  it("CANDIDATE-U-DPROT-085: 対象は移動表の順に依存しない", () => {
    const head = new Set<string>([a.to, b.to, c.to]);
    const te = new Map(
      RENUMBER_MOVES.map(({ to }) => [
        to,
        { mode: "100644", type: "blob", oid: "0".repeat(40), path: to, pathBytes: Buffer.from(to) },
      ]),
    );
    const expected = new Map([
      [a.to, { from: "L8", to: "L9" }],
      [b.to, { from: "L9", to: "L10" }],
    ]);
    expect(executedLayerRenumbers({ moves: RENUMBER_MOVES, head, te })).toEqual(expected);
    const reversed = [...RENUMBER_MOVES].reverse();
    expect(executedLayerRenumbers({ moves: reversed, head, te })).toEqual(expected);
  });
});

/** codemod が移動先の path へ書き換えた後の内容 (`TE` のまま)。 */
function testDesignMoved(source: string): string {
  return source.replaceAll(a.from, a.to);
}
