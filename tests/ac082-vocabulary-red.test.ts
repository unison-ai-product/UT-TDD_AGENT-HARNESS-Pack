import { describe, expect, it } from "vitest";
import { TARGET_PLACEMENT_ROWS } from "../src/schema/file-placement-table.ts";
import { lrgOk } from "./support/layer-registry-fixture.ts";
import { importRepoModule } from "./support/repo-layout.ts";

const registry = lrgOk().registry;
const cloneRegistry = () => structuredClone(registry);
const EXPECTED_OLD = {
  L7: ["実装", "implementation"],
  L8: ["結合テスト", "結合", "integration"],
  L9: ["総合テスト", "総合", "system"],
  L10: ["UX 磨き", "UX磨き", "磨き", "UX"],
  L11: ["総合レビュー", "UAT", "trace", "トレース"],
  L12: ["デプロイ", "deploy"],
};
const EXPECTED_ALIASES = {
  L7: ["単体", "unit"],
  L8: ["仕様書", "as-built"],
  L9: ["結合", "integration"],
  L10: ["システム", "system"],
  L11: ["UX"],
  L12: ["受入", "UAT", "acceptance"],
  L13: ["post-deploy"],
  L14: ["operational"],
};
const expectedStandalone = [
  "総合テスト",
  "UX 磨き",
  "UX磨き",
  "総合レビュー",
  "デプロイ + 受入",
  "デプロイ+受入",
];
const expectedTargets = [
  "L7-unit",
  "L9-integration",
  "L10-system",
  "L11-ux",
  "L12-acceptance",
  "L12-acceptance",
  "L13-post-deploy",
  "L14-operational",
  "L8-as-built",
];
type VocabularySuccess = {
  ok: true;
  violations: {
    path: string;
    line: number;
    column: number;
    layer: string;
    term: string;
    kind: string;
  }[];
  allowed: Record<string, number>;
  allowedByFile: Record<string, number>;
  srcCount: number;
  recordCount: number;
  overlaps: string[];
};
type VocabularyResult = VocabularySuccess | { ok: false; code: string; detail: string };
type VocabularyModule = {
  findOldLayerVocabulary: (input: Record<string, unknown>) => VocabularyResult;
  OLD_VOCAB_ALLOWED_FILES: unknown[];
  V4_LAYER_ALIASES: typeof EXPECTED_ALIASES;
  V31_LAYER_STANDALONE_TERMS: string[];
  V31_LAYER_TERMS: typeof EXPECTED_OLD;
};
async function loadVocabulary(): Promise<VocabularyModule> {
  return (await importRepoModule("src/lint/ac082-vocabulary.ts")) as VocabularyModule;
}
const checkVocabulary = (
  find: VocabularyModule["findOldLayerVocabulary"],
  files: { path: string; text: string }[],
  extra: Record<string, unknown> = {},
) => find({ registry: cloneRegistry(), files, ...extra });
function assertVocabularySuccess(result: VocabularyResult): asserts result is VocabularySuccess {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected vocabulary analysis to succeed: ${result.code}`);
}

describe("issue #2419 AC-082 old vocabulary", () => {
  it("U-TPREG-015: matches both frozen tables, standalone terms, slugs, and rejects inconsistent inputs", async () => {
    const vocabulary = await loadVocabulary();
    expect(vocabulary.V31_LAYER_TERMS).toEqual(EXPECTED_OLD);
    expect(vocabulary.V4_LAYER_ALIASES).toEqual(EXPECTED_ALIASES);
    expect(vocabulary.V31_LAYER_STANDALONE_TERMS).toEqual(expectedStandalone);
    const result = checkVocabulary(vocabulary.findOldLayerVocabulary, [
      { path: "dev/docs/x.md", text: "L8 結合テスト\nL11 受入\nL11 UAT\nL12 受入\nL7 実装" },
    ]);
    expect(result.ok).toBe(true);
    assertVocabularySuccess(result);
    expect(result.violations.map(({ layer, term }) => [layer, term])).toEqual([
      ["L8", "結合テスト"],
      ["L11", "受入"],
      ["L11", "UAT"],
      ["L7", "実装"],
    ]);
    const targets = TARGET_PLACEMENT_ROWS.filter((row) => /^TPR-03[0-8]$/.test(row.id)).map((row) =>
      row.target.split("/").filter(Boolean).at(-1),
    );
    expect(targets).toEqual(expectedTargets);
    const variants = [
      {
        registry: {
          ...cloneRegistry(),
          layers: cloneRegistry().layers.map((r) =>
            r.layer === "L14" ? { ...r, v31_layers: [...r.v31_layers, "L13"] } : r,
          ),
        },
      },
      { vocabulary: { oldTerms: { ...EXPECTED_OLD, L12: [...EXPECTED_OLD.L12, "受入"] } } },
      { vocabulary: { oldTerms: { ...EXPECTED_OLD, L8: [] } } },
      { vocabulary: { standaloneTerms: [...expectedStandalone, "UX"] } },
      {
        registry: {
          ...cloneRegistry(),
          layers: cloneRegistry().layers.map((r) =>
            r.layer === "L9" ? { ...r, name: "結合試験" } : r,
          ),
        },
      },
    ];
    for (const variant of variants) {
      const invalid = vocabulary.findOldLayerVocabulary({
        registry: cloneRegistry(),
        files: [],
        ...variant,
      } as Record<string, unknown>);
      expect(invalid).toMatchObject({ ok: false, code: "vocabulary_invalid" });
      expect("violations" in invalid).toBe(false);
    }
  });

  it("U-TPREG-016 / U-TPREG-017: reports every positive example once and rejects each negative example", async () => {
    const vocabulary = await loadVocabulary();
    const positives = [
      "L8 結合テスト",
      "L8-integration-test-design.md",
      "結合テスト (L8)",
      "L9 総合テスト",
      "L9 システムテスト",
      "L9-system-test-design.md",
      "L10 UX 磨き",
      "L10-ux-validation.md",
      "L11 総合レビュー",
      "L11 UAT",
      "L11-trace-uat.md",
      "L12 デプロイ",
      "L7 実装",
      "UX 磨き",
      "総合テスト",
      "総合レビュー",
      "デプロイ + 受入",
      "L8 の結合",
      "L8（結合）",
      "integration L8",
      "L10: UX",
      "l10 UX 磨き",
    ];
    const pos = checkVocabulary(vocabulary.findOldLayerVocabulary, [
      { path: "dev/docs/x.md", text: positives.join("\n") },
    ]);
    expect(pos.ok).toBe(true);
    assertVocabularySuccess(pos);
    expect(pos.violations).toHaveLength(positives.length);
    expect(
      pos.violations.map(({ line, column, layer, term, kind }) => [
        line,
        column,
        layer,
        term,
        kind,
      ]),
    ).toEqual([
      [1, 4, "L8", "結合テスト", "paired"],
      [2, 4, "L8", "integration", "paired"],
      [3, 1, "L8", "結合テスト", "paired"],
      [4, 4, "L9", "総合テスト", "paired"],
      [5, 4, "L9", "システムテスト", "paired"],
      [6, 4, "L9", "system", "paired"],
      [7, 5, "L10", "UX 磨き", "paired"],
      [8, 5, "L10", "UX", "paired"],
      [9, 5, "L11", "総合レビュー", "paired"],
      [10, 5, "L11", "UAT", "paired"],
      [11, 5, "L11", "trace", "paired"],
      [12, 5, "L12", "デプロイ", "paired"],
      [13, 4, "L7", "実装", "paired"],
      [14, 1, undefined, "UX 磨き", "standalone"],
      [15, 1, undefined, "総合テスト", "standalone"],
      [16, 1, undefined, "総合レビュー", "standalone"],
      [17, 1, undefined, "デプロイ + 受入", "standalone"],
      [18, 5, "L8", "結合", "paired"],
      [19, 4, "L8", "結合", "paired"],
      [20, 1, "L8", "integration", "paired"],
      [21, 6, "L10", "UX", "paired"],
      [22, 5, undefined, "UX 磨き", "standalone"],
    ]);
    expect(pos.violations.find((h) => h.line === 7)).toMatchObject({
      layer: "L10",
      term: "UX 磨き",
    });
    const negatives = [
      "L7 単体テスト",
      "L8 仕様書作成 (as-built)",
      "L9 結合テスト",
      "L10 システムテスト",
      "L11 UX 検証",
      "L12 受入 (UAT を含む)",
      "L13 デプロイ後検証",
      "L8-as-built/",
      "L9-integration/L9-integration-test-design.md",
      "L10-system/L10-system-test-design.md",
      "L11-ux/L11-ux-validation.md",
      "L12-acceptance/L12-trace-uat.md",
      "L13-post-deploy/",
      "L8-L12",
      "L8〜L12",
      "L10〜L12 の受入",
      "PLAN-L8-001",
      "IT-001",
      "UAT-003",
      "G8",
      "g8-integration",
      "TPR-031",
      "new/l9/",
      "結合テスト",
      "UX",
      "システム",
      "デプロイ",
      "L1-integration",
      "L120 結合",
      "L8/L9 結合テスト",
      "L8 integrations",
      "L10 uxbridge",
      "L8    結合テスト",
    ];
    const neg = checkVocabulary(vocabulary.findOldLayerVocabulary, [
      { path: "dev/docs/y.md", text: negatives.join("\n") },
    ]);
    expect(neg.ok).toBe(true);
    assertVocabularySuccess(neg);
    expect(neg.violations).toEqual([]);
    const boundary = checkVocabulary(vocabulary.findOldLayerVocabulary, [
      { path: "dev/docs/y2.md", text: "L8   結合テスト" },
    ]);
    expect(boundary.ok).toBe(true);
    assertVocabularySuccess(boundary);
    expect(boundary.violations).toMatchObject([
      { layer: "L8", term: "結合テスト", kind: "paired", column: 6 },
    ]);
    const postDeployment = checkVocabulary(vocabulary.findOldLayerVocabulary, [
      { path: "dev/docs/y.md", text: "L12 デプロイ後検証" },
    ]);
    expect(postDeployment.ok).toBe(true);
    assertVocabularySuccess(postDeployment);
    expect(postDeployment.violations).toMatchObject([
      { layer: "L12", term: "デプロイ", kind: "paired", column: 5 },
    ]);
  });

  it("U-TPREG-018: checks citesV31, allowed files, tables, scope, and stable ordering", async () => {
    const vocabulary = await loadVocabulary();
    expect(vocabulary.OLD_VOCAB_ALLOWED_FILES).toEqual([
      {
        path: "dev/docs/governance/candidates/ut-tdd-concept-v4-requirements.md",
        reason: "#1791 の層番号の旧→新対応表を持つ",
        ownerIssue: 1791,
        retirementCondition: "なし (対応表は旧語を持たないと成り立たない)",
        requiresHeaderNote: false,
      },
      {
        path: "dev/docs/governance/ut-tdd-agent-harness-concept_v3.1.md",
        reason: "版の付いた v3.1 の構想書。改訂しない",
        ownerIssue: 2419,
        retirementCondition: "なし (版の付いた記録)",
        requiresHeaderNote: true,
      },
      {
        path: "dev/docs/governance/ut-tdd-agent-harness-requirements_v1.2.md",
        reason:
          "版の付いた v3.1 期の要件書。層の表・gate の表・テストの種類の表を v3.1 の番号で持つ。v4 の要件は candidates/ut-tdd-concept-v4-requirements.md が持つ (r4、control の決定 2026-12-09、#2196 のコメント 7538630400)",
        ownerIssue: 1005,
        retirementCondition:
          "工程 ⑥ (要件の再整理と凍結。dev/docs/governance/roadmap.json の S06、親 Issue #1005) で本書が置き換わった時点で登録を消す",
        requiresHeaderNote: true,
      },
      {
        path: "dev/docs/design/harness/L6-function-design/target-placement-registry.md",
        reason: "目標構造の registry の設計。旧 path と旧番号を移動の元として持つ",
        ownerIssue: 2412,
        retirementCondition: "なし",
        requiresHeaderNote: false,
      },
      {
        path: "dev/docs/test-design/harness/L7-unit/L7-target-placement-registry-test-design.md",
        reason: "同上の対の L7",
        ownerIssue: 2412,
        retirementCondition: "なし",
        requiresHeaderNote: false,
      },
      {
        path: "dev/docs/design/harness/L6-function-design/old-vocabulary-boundary.md",
        reason: "本書。旧語を定義する",
        ownerIssue: 2419,
        retirementCondition: "なし",
        requiresHeaderNote: false,
      },
      {
        path: "dev/docs/test-design/harness/L7-unit/L7-old-vocabulary-boundary-test-design.md",
        reason: "本書の対の L7",
        ownerIssue: 2419,
        retirementCondition: "なし",
        requiresHeaderNote: false,
      },
      {
        path: "dev/docs/design/harness/L6-function-design/vmodel-layer-registry.md",
        reason: "層の registry の設計。v3.1 の層と retired_layers を定義する",
        ownerIssue: 2338,
        retirementCondition: "なし",
        requiresHeaderNote: false,
      },
      {
        path: "dev/docs/test-design/harness/L7-unit/L7-vmodel-layer-registry-test-design.md",
        reason: "同上の対の L7",
        ownerIssue: 2338,
        retirementCondition: "なし",
        requiresHeaderNote: false,
      },
      {
        path: "dev/tests/ac082-vocabulary-red.test.ts",
        reason: "本検査器の試験。旧語の一覧と当たる例を刺激と期待値に持つ (r5)",
        ownerIssue: 2419,
        retirementCondition: "なし (検査器がある間は旧語を持たないと成り立たない)",
        requiresHeaderNote: false,
      },
      {
        path: "dev/tests/fixtures/layer-gate-transition-consumer/docs/test-design/L9-system-test-design.md",
        reason: "v3.1 の番号の配置を持つ導入先の文書の写し。表題と本文に旧工程名を持つ (r5)",
        ownerIssue: 2848,
        retirementCondition:
          "導入先の v3.1 の番号の配置を gate が受け付けなくなり、この fixture を消す時点で登録を消す",
        requiresHeaderNote: false,
      },
      {
        path: "dev/tests/fixtures/team-suggest-design-docs-pre-retirement.json",
        reason:
          "team suggest の出力の写し。src/ の定数が返す旧 path を値に持ち、JSON なので引用を書けない (r5)",
        ownerIssue: 2420,
        retirementCondition: "src/ の旧語の残りを 0 件にし、写しの path も改める時点で登録を消す",
        requiresHeaderNote: false,
      },
    ]);
    const files = [
      { path: "dev/docs/a.md", text: "v3.1 の L8 結合テスト\nV3.1: L10 UX 磨き\n旧 L8 結合テスト" },
      { path: "dev/docs/b.md", text: "L9 総合テスト\nL9 総合テスト" },
      {
        path: "dev/docs/c.md",
        text: "| L8 結合テスト | L9 結合テスト |\n| L8 | 結合テスト |\n| L8 結合テスト",
      },
      { path: "src/x.ts", text: "L8 結合\nL8 結合" },
      { path: "dev/docs/archive/plans/p.md", text: "L8 結合" },
      { path: "docs/governance/candidates/v4-roadmap/migration/t.json", text: "L8 結合" },
      { path: "dev/docs/design/harness/L10-ux/x.md", text: "L8 結合" },
    ];
    const allowed = [
      {
        path: "dev/docs/b.md",
        reason: "test fixture allowlist row",
        ownerIssue: 2419,
        retirementCondition: "fixture の検査後に取り除く",
        requiresHeaderNote: false,
      },
    ];
    const a = checkVocabulary(vocabulary.findOldLayerVocabulary, files, {
      allowedFiles: allowed,
      transitional: ["src/", "dev/docs/design/harness/L10-ux/"],
    });
    const b = checkVocabulary(vocabulary.findOldLayerVocabulary, [...files].reverse(), {
      allowedFiles: allowed,
      transitional: ["src/", "dev/docs/design/harness/L10-ux/"],
    });
    expect(a.ok).toBe(true);
    assertVocabularySuccess(a);
    expect(b.ok).toBe(true);
    assertVocabularySuccess(b);
    expect(a).toEqual(b);
    expect(a.violations).toEqual([
      {
        path: "dev/docs/a.md",
        line: 3,
        column: 6,
        layer: "L8",
        term: "結合テスト",
        kind: "paired",
      },
      {
        path: "dev/docs/c.md",
        line: 1,
        column: 6,
        layer: "L8",
        term: "結合テスト",
        kind: "paired",
      },
      {
        path: "dev/docs/c.md",
        line: 3,
        column: 6,
        layer: "L8",
        term: "結合テスト",
        kind: "paired",
      },
    ]);
    expect(a.allowed).toMatchObject({ v31: 2, allowed_file: 2 });
    expect(a.srcCount).toBe(2);
  });

  it("U-TPREG-019: counts audit/evidence records separately and leaves state in scan scope", async () => {
    const vocabulary = await loadVocabulary();
    const result = checkVocabulary(vocabulary.findOldLayerVocabulary, [
      { path: "dev/docs/d.md", text: "L8 結合" },
      { path: ".ut-tdd/audit/a.md", text: "L8 結合\nL8 結合" },
      { path: ".ut-tdd/evidence/e.md", text: "L9 総合テスト" },
      { path: ".ut-tdd/state/s.md", text: "L8 結合" },
    ]);
    expect(result.ok).toBe(true);
    assertVocabularySuccess(result);
    expect(result.violations.map(({ path }) => path)).toEqual([
      ".ut-tdd/state/s.md",
      "dev/docs/d.md",
    ]);
    expect(result.recordCount).toBe(3);
    expect(result.srcCount).toBe(0);
    const records = checkVocabulary(vocabulary.findOldLayerVocabulary, [
      { path: ".ut-tdd/audit/a.md", text: "L8 結合" },
      { path: ".ut-tdd/evidence/e.md", text: "L8 結合" },
    ]);
    expect(records.ok).toBe(true);
    assertVocabularySuccess(records);
    expect([records.violations, records.recordCount]).toEqual([[], 2]);
  });

  it("U-TPREG-020: reports allowlist/transitional overlaps once without counting them", async () => {
    const vocabulary = await loadVocabulary();
    const overlap = "dev/docs/x/allowed.md";
    const clear = "dev/docs/z.md";
    const input = {
      registry: cloneRegistry(),
      transitional: [{ path: "dev/docs/x/" }],
      allowedFiles: [overlap, clear].map((path) => ({
        path,
        reason: "test fixture allowlist row",
        ownerIssue: 2419,
        retirementCondition: "fixture の検査後に取り除く",
        requiresHeaderNote: false,
      })),
      files: [
        { path: overlap, text: "L9 総合テスト\nL9 総合テスト" },
        { path: clear, text: "L9 総合テスト\nL9 総合テスト" },
      ],
    };
    const a = vocabulary.findOldLayerVocabulary(input);
    const b = vocabulary.findOldLayerVocabulary({ ...input, files: [...input.files].reverse() });
    expect(a.ok).toBe(true);
    assertVocabularySuccess(a);
    expect(b.ok).toBe(true);
    assertVocabularySuccess(b);
    expect(a).toEqual(b);
    expect(a.violations).toEqual([]);
    expect(a.allowed.allowed_file).toBe(2);
    expect(a.overlaps).toEqual([overlap]);
  });
});
