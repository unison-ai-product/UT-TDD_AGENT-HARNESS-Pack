import { describe, expect, it } from "vitest";
import { checkPairRetirement } from "../src/gate/pair-retirement.ts";
import {
  createPairRetirementGitFixture,
  designDoc,
  testDesignDoc,
} from "./support/pair-retirement-fixture.ts";

// Issue #2868 logical-path-roots.md §5.7。一時の git repo だけを使う。
// path は区切りを分けて組み立てる。再編の変換が文字列を書き換えても、旧・新の両配置を表せるようにする。
const DEV = ["dev", ""].join("/");
const at = (...segments: string[]): string => segments.join("/");

type Files = Record<string, string>;

const designRoot = at("docs", "design", "harness", "");
const testRoot = at("docs", "test-design", "harness", "");
const designA = `${designRoot}${at("L1-requirements", "a.md")}`;
const designB = `${designRoot}${at("L2-screen", "b.md")}`;
const designC = `${designRoot}${at("L3-functional", "c.md")}`;
/** 移動で層番号と置き場が変わるテスト設計。 */
const testOld = `${testRoot}L8-integration-test-design.md`; // v3.1 の配置の path
const testMoved = `${DEV}${testRoot}${at("L9-integration", "L9-integration-test-design.md")}`;
const record = at("docs", "governance", "design-pair-retirements", "issue-1.json");

const tree = (prefix: string, testDesign: string, designs: Record<string, string>): Files => ({
  ...Object.fromEntries(
    Object.entries(designs).map(([path, layer]) => [
      `${prefix}${path}`,
      designDoc(layer, testDesign),
    ]),
  ),
  [testDesign]: testDesignDoc(`${prefix}${designRoot}`),
});
const before = tree("", testOld, { [designA]: "L1", [designB]: "L2" });
const moved = tree(DEV, testMoved, { [designA]: "L1", [designB]: "L2" });
const without = (files: Files, path: string): Files =>
  Object.fromEntries(Object.entries(files).filter(([key]) => key !== path));
const declaration = (design: string, testDesign: string) => ({ design, testDesign });
const declared = (...pairs: ReturnType<typeof declaration>[]): string => JSON.stringify({ pairs });

function run(base: Files, head: Files) {
  const fixture = createPairRetirementGitFixture(base, head);
  try {
    const result = checkPairRetirement(fixture.root, fixture.baseCommit, fixture.headCommit);
    const findings = result.messages.filter((m) => !m.startsWith("pair-retirement - compared "));
    return { ok: result.ok, findings };
  } finally {
    fixture.cleanup();
  }
}

const lost = (design: string) =>
  `pair-retirement - undeclared lost pair ${JSON.stringify([design, testOld])}`;

describe("対の照合の文書 ID", () => {
  it("CANDIDATE-U-LOGPATH-047 層番号が変わる移動は対の喪失にしない", () => {
    expect(run(before, moved)).toEqual({ ok: true, findings: [] });
  });

  it("CANDIDATE-U-LOGPATH-048 移動と同時に失われた対だけを喪失にする", () => {
    expect(run(before, without(moved, `${DEV}${designA}`))).toEqual({
      ok: false,
      findings: [lost(designA)],
    });
    // pair_artifact を外し、同じ数の別の対を足しても隠れない。
    const replaced = {
      ...moved,
      [`${DEV}${designB}`]: "---\nlayer: L2\nstatus: confirmed\n---\n",
      [`${DEV}${designC}`]: designDoc("L3", testMoved),
    };
    expect(run(before, replaced)).toEqual({ ok: false, findings: [lost(designB)] });
  });

  it("CANDIDATE-U-LOGPATH-049 同じ文書が旧・新の両方にある tree は止める", () => {
    for (const copy of [before[designA] as string, designDoc("L1", testMoved)]) {
      // head に旧の copy が残る。新 root の対だけを読むと、移動先の削除を隠せる。
      const inHead = run(before, { ...moved, [designA]: copy });
      const inBase = run({ ...moved, [designA]: copy }, moved);
      for (const result of [inHead, inBase]) {
        expect(result.ok).toBe(false);
        expect(result.findings.join("\n")).toContain("pair_document_ambiguous");
      }
    }
    const transitional = `${designRoot}${at("L10-ux", "x.md")}`; // v3.1 の番号のまま残す経過措置の path (O-08)
    expect(run(before, { ...moved, [transitional]: "# ux\n" })).toEqual({
      ok: true,
      findings: [],
    });
  });

  it("CANDIDATE-U-LOGPATH-050 別の文書が同じ文書 ID になる tree は止める", () => {
    const result = run(before, { ...moved, [testOld]: "# 別の文書\n" });
    expect(result.ok).toBe(false);
    expect(result.findings.join("\n")).toContain("pair_document_ambiguous");
  });

  it("CANDIDATE-U-LOGPATH-050 層の dir の外と中の同名の文書を置いた比較元は、対の付け替えを通さない", () => {
    const flat = `${testRoot}L7-example.md`;
    const nested = `${testRoot}${at("L7-unit", "L7-example.md")}`;
    const base = { [designA]: designDoc("L1", flat), [flat]: testDesignDoc(designRoot) };
    const head = { [designA]: designDoc("L1", nested), [nested]: testDesignDoc(designRoot) };
    const result = run({ ...base, [nested]: testDesignDoc(designRoot) }, head);
    expect(result.ok).toBe(false);
    expect(result.findings.join("\n")).toContain("pair_document_ambiguous");
  });

  it("CANDIDATE-U-LOGPATH-049 設計とテスト設計の外の Markdown が旧・新の両方にあっても止めない", () => {
    const readme = at("docs", "governance", "design-pair-retirements", "README.md");
    const both = { [readme]: "# 旧\n", [`${DEV}${readme}`]: "# 新\n" };
    expect(run({ ...before, ...both }, { ...moved, ...both })).toEqual({ ok: true, findings: [] });
  });

  it("CANDIDATE-U-LOGPATH-051 退役の宣言は旧・新のどちらの表記でも同じ対を指す", () => {
    const retired = without(moved, `${DEV}${designA}`);
    for (const pair of [
      declaration(designA, testOld),
      declaration(`${DEV}${designA}`, testMoved),
    ]) {
      expect(run(before, { ...retired, [`${DEV}${record}`]: declared(pair) })).toEqual({
        ok: true,
        findings: [],
      });
    }
    const twice = declared(
      declaration(designA, testOld),
      declaration(`${DEV}${designA}`, testMoved),
    );
    const result = run(before, { ...retired, [`${DEV}${record}`]: twice });
    expect(result.ok).toBe(false);
    expect(result.findings.join("\n")).toContain("duplicate pair");
  });
});
