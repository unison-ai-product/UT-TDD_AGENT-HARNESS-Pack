import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTestDesignNaming } from "../src/doctor/plan-governance.ts";
import {
  analyzeTestDesignNaming,
  loadTestDesignDocs,
  loadTestDesignLayerSets,
  type TestDesignDocEntry,
  testDesignLayerSets,
  testDesignNamingMessages,
} from "../src/lint/test-design-naming.ts";
import { resolveVModelRoots } from "../src/shared/design-root.ts";

/**
 * 実配置の test-design 文書と registry の base root (#2843)。doctor の root 選択と同じく既存 resolver で
 * 旧配置 (`<root>/docs`) と目標配置 (`<root>/dev/docs`) を見分け、文書と registry を同じ base から読む。
 */
function placedBase(repoRoot: string): string {
  return resolveVModelRoots(repoRoot).testDesignRoot.startsWith("dev/")
    ? join(repoRoot, "dev")
    : repoRoot;
}
const REAL_BASE = placedBase(process.cwd());
const LAYERS = loadTestDesignLayerSets(REAL_BASE);
/** 小さな fixture 用に、与えた層だけを許可する層集合 (両配置共通)。 */
function layersOf(...ids: string[]) {
  return { legacy: new Set(ids), target: new Set(ids), targetCoverage: new Set(ids) };
}
const LEGACY = ["L7", "L8", "L9", "L10", "L12", "L14"];
const TARGET = ["L7", "L8", "L9", "L10", "L11", "L12", "L14"];
const DIR_OF: Record<string, string> = {
  L7: "L7-unit",
  L8: "L8-spec",
  L9: "L9-integration",
  L10: "L10-system",
  L11: "L11-ux",
  L12: "L12-acceptance",
  L14: "L14-operational",
};

function docName(layer: string): string {
  return `${layer}-sample-test-design.md`;
}

function makeRepo(opts: {
  layers: string[];
  target: boolean;
  withRegistry?: boolean;
  skip?: string[];
}): string {
  const root = mkdtempSync(join(tmpdir(), "tdnv4-"));
  const base = join(root, "docs", "test-design", "harness");
  for (const layer of opts.layers) {
    if (opts.skip?.includes(layer)) continue;
    const dir = opts.target ? join(base, DIR_OF[layer]) : base;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, docName(layer)), `---\nexecuted_at_layer: ${layer}\n---\n`);
  }
  if (opts.withRegistry !== false) {
    const dest = join(root, "docs", "process");
    mkdirSync(dest, { recursive: true });
    cpSync(
      join(REAL_BASE, "docs/process/vmodel-layer-registry.yaml"),
      join(dest, "vmodel-layer-registry.yaml"),
    );
  }
  return root;
}

function analyzeRepo(root: string, expectedChecked?: number) {
  return analyzeTestDesignNaming(
    loadTestDesignDocs(root),
    loadTestDesignLayerSets(root),
    expectedChecked === undefined ? {} : { expectedChecked },
  );
}

describe("test-design right-arm naming lint (U-TDNAME, PLAN-RECOVERY-09)", () => {
  it("U-TDNAME-001: 右腕層命名 + executed_at_layer 一致は準拠", () => {
    const r = analyzeTestDesignNaming(
      [
        { name: "L9-integration-test-design.md", executedAtLayer: "L9" },
        { name: "L14-operational-test-design.md", executedAtLayer: "L14" },
        { name: "README.md", executedAtLayer: null },
        { name: "proposal-document-coverage-routing.md", executedAtLayer: "L7-L14" },
      ],
      layersOf("L9", "L14"),
      {},
    );
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(2); // 明示許可 2 件は対象外
  });

  it("U-TDNAME-002: 左腕層命名 (旧 L1/L3) は violation (fail-close)", () => {
    const r = analyzeTestDesignNaming(
      [
        { name: "L1-operational-test-design.md", executedAtLayer: "L14" },
        { name: "L3-acceptance-test-design.md", executedAtLayer: "L12" },
      ],
      layersOf(),
      {},
    );
    expect(r.ok).toBe(false);
    expect(r.violations).toHaveLength(2);
    expect(r.violations[0]).toContain("右腕層でない");
  });

  it("U-TDNAME-003: 標準外 filename / executed_at_layer 不一致は violation", () => {
    const r = analyzeTestDesignNaming(
      [
        { name: "ux-notes.md", executedAtLayer: "L11" }, // 標準外命名
        { name: "L11-ux-validation-test-design.md", executedAtLayer: "L2" }, // 層不一致
        { name: "L10-system-test-design.md", executedAtLayer: null }, // 欠落
      ],
      layersOf("L10", "L11"),
      {},
    );
    expect(r.ok).toBe(false);
    // 層の被覆 (tdn.layer_uncovered) は別の oracle。ここは命名・層不一致の 3 件を見る
    expect(r.violations.filter((v) => !v.startsWith("tdn.layer_uncovered"))).toHaveLength(3);
    expect(testDesignNamingMessages(r)[0]).toContain("violation");
  });

  it("U-TDNAME-004: 実 repo 回帰ガード — 全 test-design doc が右腕層命名に準拠", () => {
    const r = analyzeTestDesignNaming(loadTestDesignDocs(REAL_BASE), LAYERS);
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checked).toBeGreaterThanOrEqual(6); // L7/L8/L9/L10/L12/L14
  });

  it("U-TDNAME-005: 大文字拡張子 (.MD) は検査対象に入り violation (case-bypass 穴を塞ぐ)", () => {
    const root = mkdtempSync(join(tmpdir(), "tdname-case-"));
    const dir = join(root, "docs", "test-design", "harness");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "L1-old.MD"), "---\nexecuted_at_layer: L14\n---\n");
    writeFileSync(join(dir, "L9-integration-test-design.md"), "---\nexecuted_at_layer: L9\n---\n");
    const r = analyzeTestDesignNaming(loadTestDesignDocs(root), LAYERS);
    expect(r.ok).toBe(false);
    expect(r.violations.some((v) => v.includes("L1-old.MD"))).toBe(true);
  });

  it("U-TDNAME-006: frontmatter の trailing comment / quote 付き値を正しく抽出 (crying-wolf 防止)", () => {
    const root = mkdtempSync(join(tmpdir(), "tdname-fm-"));
    const dir = join(root, "docs", "test-design", "harness");
    mkdirSync(dir, { recursive: true });
    // コメント付き値 + 本文に紛らわしい例示行があっても frontmatter を優先
    writeFileSync(
      join(dir, "L9-integration-test-design.md"),
      '---\nexecuted_at_layer: "L9"  # 実施層\n---\n\n例: executed_at_layer: L99 と書く\n',
    );
    const r = analyzeTestDesignNaming(loadTestDesignDocs(root), layersOf("L9"));
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });
});

describe("test-design 命名検査の再編対応 (CANDIDATE-U-TDNV4, Issue #2807)", () => {
  it("CANDIDATE-U-TDNV4-001: 文書 0 件は tdn.zero_targets で fail", () => {
    const r = analyzeTestDesignNaming([], LAYERS);
    expect(r.ok).toBe(false);
    expect(r.violations.join(";")).toContain("tdn.zero_targets");
  });

  it("CANDIDATE-U-TDNV4-002: 層別の子 directory へ移しても列挙し checked は 0 でない", () => {
    const docs = loadTestDesignDocs(makeRepo({ layers: LEGACY, target: true }));
    expect(docs.filter((d) => d.placement === "target").length).toBeGreaterThanOrEqual(6);
    expect(analyzeTestDesignNaming(docs, LAYERS).checked).toBeGreaterThan(0);
  });

  it("CANDIDATE-U-TDNV4-003: 許可層は registry から導き L11 を含み L13 を含まない", () => {
    for (const l of TARGET) expect(LAYERS.target.has(l)).toBe(true);
    expect(LAYERS.target.has("L13")).toBe(false);
    expect([...LAYERS.legacy].sort()).toEqual([...LEGACY].sort());
  });

  it("CANDIDATE-U-TDNV4-004: L11-ux/L11-ux-validation-test-design.md が合格する", () => {
    const root = makeRepo({ layers: TARGET, target: true });
    const dir = join(root, "docs/test-design/harness/L11-ux");
    rmSync(join(dir, docName("L11")));
    writeFileSync(
      join(dir, "L11-ux-validation-test-design.md"),
      "---\nexecuted_at_layer: L11\n---\n",
    );
    const r = analyzeRepo(root);
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("CANDIDATE-U-TDNV4-005: 1 層の文書が欠けると tdn.layer_uncovered で fail", () => {
    const r = analyzeRepo(makeRepo({ layers: TARGET, target: true, skip: ["L11"] }));
    expect(r.ok).toBe(false);
    expect(r.violations).toContain("tdn.layer_uncovered:L11");
  });

  it("CANDIDATE-U-TDNV4-006: expectedChecked の一致は合格、1 ずれは tdn.count_mismatch", () => {
    const root = makeRepo({ layers: TARGET, target: true });
    expect(analyzeRepo(root, TARGET.length).violations).toEqual([]);
    for (const n of [TARGET.length - 1, TARGET.length + 1]) {
      expect(analyzeRepo(root, n).violations.join(";")).toContain("tdn.count_mismatch");
    }
  });

  it("CANDIDATE-U-TDNV4-007: directory 層・file 名・metadata の不一致は tdn.dir_layer_mismatch", () => {
    const place = (dir: string, file: string, meta: string | null) => {
      const root = makeRepo({ layers: TARGET, target: true });
      const d = join(root, "docs/test-design/harness", dir);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, file), meta ? `---\nexecuted_at_layer: ${meta}\n---\n` : "---\n---\n");
      return analyzeRepo(root).violations.join(";");
    };
    expect(place("L11-ux", "L10-extra-test-design.md", "L10")).toContain("tdn.dir_layer_mismatch");
    expect(place("L10-system", "L11-extra-test-design.md", "L11")).toContain(
      "tdn.dir_layer_mismatch",
    );
    expect(place("L11-ux", "L11-extra-test-design.md", null)).toContain("tdn.dir_layer_mismatch");
  });

  it("CANDIDATE-U-TDNV4-008: 旧配置では L11 の file 名を拒否し他は違反にしない", () => {
    const root = makeRepo({ layers: LEGACY, target: false });
    writeFileSync(
      join(root, "docs/test-design/harness", docName("L11")),
      "---\nexecuted_at_layer: L11\n---\n",
    );
    const r = analyzeRepo(root);
    expect(r.ok).toBe(false);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]).toContain("右腕層でない");
  });

  it("CANDIDATE-U-TDNV4-009: root 欠落は例外でなく tdn.root_missing、未知の directory は tdn.unknown_dir", () => {
    const empty = mkdtempSync(join(tmpdir(), "tdnv4-empty-"));
    expect(analyzeRepo(empty).violations.join(";")).toContain("tdn.root_missing");
    const root = makeRepo({ layers: TARGET, target: true });
    const misc = join(root, "docs/test-design/harness/misc");
    mkdirSync(misc);
    writeFileSync(join(misc, "note.md"), "x");
    expect(analyzeRepo(root).violations.join(";")).toContain("tdn.unknown_dir");
  });

  it("CANDIDATE-U-TDNV4-010: registry が読めないとき doctor check は tdn.registry_unreadable で fail", () => {
    const root = makeRepo({ layers: LEGACY, target: false, withRegistry: false });
    const r = checkTestDesignNaming(root);
    expect(r.ok).toBe(false);
    expect(r.messages.join(";")).toContain("tdn.registry_unreadable");
    // 不正な行を黙って捨てて合格にしない
    const bad = testDesignLayerSets({
      layers: [{ layer: "L7", v31_layers: ["L7"] }, { layer: 42 }],
    });
    expect(bad.unreadable).toBe(true);
    const r2 = analyzeTestDesignNaming([{ name: docName("L7"), executedAtLayer: "L7" }], bad);
    expect(r2.ok).toBe(false);
    expect(r2.violations).toContain("tdn.registry_unreadable");
  });

  it("CANDIDATE-U-TDNV4-011: 許可層に無い L99 は目標・旧配置とも拒否", () => {
    const root = makeRepo({ layers: TARGET, target: true });
    const d = join(root, "docs/test-design/harness/L99-x");
    mkdirSync(d);
    writeFileSync(join(d, "L99-x-test-design.md"), "---\nexecuted_at_layer: L99\n---\n");
    expect(analyzeRepo(root).violations.join(";")).toContain("L99");
    const legacy = makeRepo({ layers: LEGACY, target: false });
    writeFileSync(
      join(legacy, "docs/test-design/harness/L99-x-test-design.md"),
      "---\nexecuted_at_layer: L99\n---\n",
    );
    expect(analyzeRepo(legacy).ok).toBe(false);
  });

  it("CANDIDATE-U-TDNV4-012: 実 repo (旧配置) は合格し全許可層が 1 件以上", () => {
    const docs: TestDesignDocEntry[] = loadTestDesignDocs(REAL_BASE);
    const r = analyzeTestDesignNaming(docs, LAYERS);
    expect(r.violations).toEqual([]);
    expect(r.checked).toBeGreaterThan(0);
    expect(checkTestDesignNaming(process.cwd()).ok).toBe(true);
  });

  it("CANDIDATE-U-TDNV4-015: dev/docs 配置の tree は repo 起点では 0 件、配置解決した base 起点で全件を検査する", () => {
    const root = makeRepo({ layers: TARGET, target: true });
    mkdirSync(join(root, "dev"));
    renameSync(join(root, "docs"), join(root, "dev", "docs"));
    expect(placedBase(root)).toBe(join(root, "dev"));
    const legacy = makeRepo({ layers: LEGACY, target: false });
    expect(placedBase(legacy)).toBe(legacy);
    expect(analyzeRepo(root).checked).toBe(0);
    const r = analyzeRepo(placedBase(root));
    expect(r.violations).toEqual([]);
    expect(r.checked).toBe(TARGET.length);
  });

  it("CANDIDATE-U-TDNV4-013: coverage必須層は v31_layers が空でない許可層で L8 を含まず、L8 の有無で変わらない", () => {
    const required = ["L7", "L9", "L10", "L11", "L12", "L14"];
    expect([...LAYERS.target].sort()).toEqual([...TARGET].sort());
    expect([...LAYERS.targetCoverage].sort()).toEqual([...required].sort());
    expect(LAYERS.targetCoverage.has("L8")).toBe(false);
    expect(LAYERS.targetCoverage.has("L13")).toBe(false);
    const withL8 = analyzeRepo(makeRepo({ layers: TARGET, target: true }));
    expect(withL8.violations).toEqual([]);
    expect(withL8.checked).toBe(TARGET.length);
    const noL8 = analyzeRepo(makeRepo({ layers: TARGET, target: true, skip: ["L8"] }));
    expect(noL8.violations).toEqual([]);
    expect(noL8.ok).toBe(true);
    for (const layer of required) {
      const r = analyzeRepo(makeRepo({ layers: TARGET, target: true, skip: [layer] }));
      expect(r.ok).toBe(false);
      expect(r.violations).toContain(`tdn.layer_uncovered:${layer}`);
    }
  });

  it("CANDIDATE-U-TDNV4-013: v31_layers の欠落・null は tdn.registry_unreadable で fail-close", () => {
    const layer = (id: string, v31?: string[] | null) => ({
      layer: id,
      ...(v31 === undefined ? {} : { v31_layers: v31 }),
    });
    for (const bad of [undefined, null]) {
      const sets = testDesignLayerSets({
        layers: [layer("L7", ["L7"]), layer("L11", bad), layer("L8", [])],
      });
      expect(sets.unreadable).toBe(true);
      const r = analyzeTestDesignNaming([{ name: docName("L7"), executedAtLayer: "L7" }], sets);
      expect(r.ok).toBe(false);
      expect(r.violations).toContain("tdn.registry_unreadable");
    }
  });

  it("CANDIDATE-U-TDNV4-014: L8-as-built の Markdown は全件列挙し非標準名を拒否、YAML は対象外", () => {
    const root = makeRepo({ layers: TARGET, target: true, skip: ["L8"] });
    const d = join(root, "docs/test-design/harness/L8-as-built");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "L8-as-built-test-design.md"), "---\nexecuted_at_layer: L8\n---\n");
    writeFileSync(join(d, "as-built-specification.md"), "x");
    writeFileSync(join(d, "discrepancy-register.yaml"), "a: 1\n");
    // 明示許可 (README.md) は L8-as-built では免除されない
    writeFileSync(join(d, "README.md"), "x");
    const docs = loadTestDesignDocs(root).filter((x) => x.dirLayer === "L8");
    expect(docs.map((x) => x.name).sort()).toEqual([
      "L8-as-built-test-design.md",
      "README.md",
      "as-built-specification.md",
    ]);
    const r = analyzeRepo(root);
    expect(r.ok).toBe(false);
    expect(r.checked).toBe(TARGET.length - 1 + 3);
    expect(r.violations.filter((v) => v.includes("命名標準外"))).toHaveLength(2);
    expect(r.violations.join(";")).not.toContain("discrepancy-register");
  });
});
